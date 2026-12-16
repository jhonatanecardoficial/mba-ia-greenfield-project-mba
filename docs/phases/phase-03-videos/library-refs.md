---
libs:
  "@aws-sdk/client-s3":
    version: "^3.x"
    context7_id: "/aws/aws-sdk-js-v3"
    fetched_at: "2026-12-15T23:20:00Z"
  "@aws-sdk/s3-request-presigner":
    version: "^3.x"
    context7_id: "/aws/aws-sdk-js-v3"
    fetched_at: "2026-12-15T23:20:00Z"
  "@nestjs/bullmq":
    version: "^11.x"
    context7_id: "/nestjs/bull"
    fetched_at: "2026-12-15T23:20:00Z"
  bullmq:
    version: "^5.x"
    context7_id: "/taskforcesh/bullmq"
    fetched_at: "2026-12-15T23:20:00Z"
sources_mtime:
  docs/decisions/technical-decisions-phase-03-videos.md: "2026-12-16T00:08:28Z"
---

# phase-03-videos — Library References

Distilled documentation for Phase 03 libraries verified via Context7. Every implementation and worker module must follow these exact patterns and installed API contracts.

---

## `@aws-sdk/client-s3` & `@aws-sdk/s3-request-presigner`

**Source:** `/aws/aws-sdk-js-v3` (Context7). Maps to `phase-03-videos/TD-02`, `TD-03`, and `TD-06`.

### MinIO + AWS SDK v3 Client Initialization

MinIO requires path-style addressing (`forcePathStyle: true`). In addition, recent `@aws-sdk/client-s3` v3 releases enable flexible request checksums by default (`WHEN_SUPPORTED`), which appends `x-amz-checksum-crc32` query/signature parameters that break plain HTTP client `PUT` uploads against presigned URLs unless explicitly restricted to `WHEN_REQUIRED`.

When `nestjs-api` runs inside Docker (`S3_ENDPOINT=http://minio:9000`) while external clients upload to `http://localhost:9000`, SigV4 includes the `host` header in the signature: **use two separate `S3Client` instances** (`internalClient` for container-to-MinIO API/worker calls and `publicSigningClient` configured with `S3_PUBLIC_ENDPOINT` exclusively for client-facing `getSignedUrl()` calls).

```typescript
import { S3Client } from '@aws-sdk/client-s3';

const internalClient = new S3Client({
  region: config.region,
  endpoint: config.endpoint,
  credentials: {
    accessKeyId: config.accessKeyId,
    secretAccessKey: config.secretAccessKey,
  },
  forcePathStyle: true,
  requestChecksumCalculation: 'WHEN_REQUIRED',
  responseChecksumValidation: 'WHEN_REQUIRED',
});

const publicSigningClient = new S3Client({
  region: config.region,
  endpoint: config.publicEndpoint, // e.g., http://localhost:9000
  credentials: {
    accessKeyId: config.accessKeyId,
    secretAccessKey: config.secretAccessKey,
  },
  forcePathStyle: true,
  requestChecksumCalculation: 'WHEN_REQUIRED',
  responseChecksumValidation: 'WHEN_REQUIRED',
});
```

### Multipart Upload Commands & Presigning

```typescript
import {
  CreateMultipartUploadCommand,
  UploadPartCommand,
  CompleteMultipartUploadCommand,
  AbortMultipartUploadCommand,
  HeadObjectCommand,
  GetObjectCommand,
  PutObjectCommand,
  DeleteObjectCommand,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { Readable } from 'node:stream';

// 1. Initiate multipart upload (internalClient)
const created = await internalClient.send(
  new CreateMultipartUploadCommand({
    Bucket: bucket,
    Key: storageKey,
    ContentType: mimeType,
  }),
);
const uploadId = created.UploadId!;

// 2. Presign individual part PUT URL (publicSigningClient so Host matches client)
const partUrl = await getSignedUrl(
  publicSigningClient,
  new UploadPartCommand({
    Bucket: bucket,
    Key: storageKey,
    UploadId: uploadId,
    PartNumber: partNumber, // 1..10000
  }),
  { expiresIn: presignedExpirationSeconds },
);

// 3. Complete multipart upload (Parts MUST be sorted ascending by PartNumber)
await internalClient.send(
  new CompleteMultipartUploadCommand({
    Bucket: bucket,
    Key: storageKey,
    UploadId: uploadId,
    MultipartUpload: {
      Parts: parts
        .slice()
        .sort((a, b) => a.PartNumber - b.PartNumber),
    },
  }),
);

// 4. Verify uploaded object size after completion
const head = await internalClient.send(
  new HeadObjectCommand({ Bucket: bucket, Key: storageKey }),
);
const actualBytes = head.ContentLength ?? 0;

// 5. Byte-range stream download with leak cleanup
const objectOutput = await internalClient.send(
  new GetObjectCommand({
    Bucket: bucket,
    Key: storageKey,
    Range: `bytes=${start}-${end}`,
  }),
);
const bodyStream = objectOutput.Body as Readable;
res.on('close', () => {
  if (!bodyStream.destroyed) {
    bodyStream.destroy();
  }
});
bodyStream.pipe(res);
```

### Pitfalls Checked
- Always strip/normalize surrounding quotes on `ETag` cleanly if needed when passing `ETag` to `CompleteMultipartUploadCommand`, and guarantee ascending `PartNumber` ordering.
- Always implement `OnModuleDestroy` on `StorageService` calling `internalClient.destroy()` and `publicSigningClient.destroy()` so Jest integration/E2E runs exit without leaked HTTP sockets.

---

## `@nestjs/bullmq` & `bullmq`

**Source:** `/nestjs/bull` and `/taskforcesh/bullmq` (Context7). Maps to `phase-03-videos/TD-01`, `TD-04`, and `TD-07`.

### Version Compatibility Note (Legacy `@nestjs/bull` vs `@nestjs/bullmq`)

> **Important:** The repository rule `.agents/skills/nestjs-best-practices/rules/micro-use-queues.md` illustrates legacy `@nestjs/bull` decorators (`@Process(...)`, `@OnQueueCompleted()`). **Those decorators do NOT exist in `@nestjs/bullmq`.** Phase 03 uses `@nestjs/bullmq` + `bullmq` and MUST follow the `WorkerHost` / `@OnWorkerEvent` API below.

### Module Setup (`BullModule.forRootAsync` & `registerQueue`)

```typescript
import { BullModule } from '@nestjs/bullmq';
import { ConfigModule, ConfigType } from '@nestjs/config';
import queueConfig from '../config/queue.config';

BullModule.forRootAsync({
  imports: [ConfigModule],
  inject: [queueConfig.KEY],
  useFactory: (cfg: ConfigType<typeof queueConfig>) => ({
    connection: {
      host: cfg.redisHost,
      port: cfg.redisPort,
      password: cfg.redisPassword || undefined,
      maxRetriesPerRequest: null, // required by BullMQ blocking connections
    },
    defaultJobOptions: {
      attempts: 3,
      backoff: { type: 'exponential', delay: 2000 },
      removeOnComplete: { count: 100 },
      removeOnFail: { count: 500 },
    },
  }),
});

BullModule.registerQueue({
  name: VIDEO_PROCESSING_QUEUE,
});
```

### Producer (`@InjectQueue`)

```typescript
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';

@Injectable()
export class VideoProcessingProducer {
  constructor(
    @InjectQueue(VIDEO_PROCESSING_QUEUE)
    private readonly queue: Queue<VideoProcessingJobData>,
  ) {}

  async enqueueProcessing(data: VideoProcessingJobData): Promise<void> {
    await this.queue.add(VIDEO_PROCESSING_JOB_NAME, data, {
      jobId: `video-process-${data.videoId}`,
      attempts: 3,
      backoff: { type: 'exponential', delay: 2000 },
      removeOnComplete: true,
      removeOnFail: false,
    });
  }
}
```

### Worker (`@Processor` + `extends WorkerHost` + `@OnWorkerEvent`)

```typescript
import { OnWorkerEvent, Processor, WorkerHost } from '@nestjs/bullmq';
import { Job, UnrecoverableError } from 'bullmq';

@Processor(VIDEO_PROCESSING_QUEUE, { concurrency: 2 })
export class VideoProcessingProcessor extends WorkerHost {
  async process(job: Job<VideoProcessingJobData>): Promise<void> {
    // Non-video / corrupt payload triggers immediate permanent failure without exhausting retries
    if (isMalformedMedia) {
      throw new UnrecoverableError('Invalid or corrupted video container');
    }
    // ... extract metadata, generate thumbnail, mark video ready
  }

  @OnWorkerEvent('failed')
  async onFailed(job: Job<VideoProcessingJobData> | undefined, error: Error): Promise<void> {
    if (!job) return;
    const isUnrecoverable = error instanceof UnrecoverableError;
    const attempts = job.opts.attempts ?? 1;
    if (isUnrecoverable || job.attemptsMade >= attempts) {
      await this.videosService.markFailed(job.data.videoId, error.message);
    }
  }
}
```

### Pitfalls Checked
- Close `Queue` / Nest `ApplicationContext` (`app.close()`) in integration tests so ioredis sockets disconnect cleanly and Jest exits without `--forceExit`.
- Use `@nestjs/bullmq` `WorkerHost` in `WorkerAppModule` (`video-worker` container), while `nestjs-api` only registers the queue producer (`BullModule.registerQueue`) — preventing `nestjs-api` from consuming worker jobs locally.

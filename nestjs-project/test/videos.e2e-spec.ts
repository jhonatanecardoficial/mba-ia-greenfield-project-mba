import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { ThrottlerStorage, ThrottlerStorageService } from '@nestjs/throttler';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFile, rm } from 'node:fs/promises';
import { promisify } from 'node:util';
import request from 'supertest';
import type { Response as SupertestResponse } from 'supertest';
import { App } from 'supertest/types';
import { DataSource } from 'typeorm';
import { AppModule } from '../src/app.module';
import { AuthService } from '../src/auth/auth.service';
import { DomainExceptionFilter } from '../src/common/filters/domain-exception.filter';
import { ValidationExceptionFilter } from '../src/common/filters/validation-exception.filter';
import { StorageService } from '../src/storage/storage.service';
import { cleanAllTables } from '../src/test/create-test-data-source';
import { VideoStatus } from '../src/videos/enums/video-status.enum';

const execFileAsync = promisify(execFile);

function binaryParser(
  res: SupertestResponse,
  callback: (err: Error | null, body?: Buffer) => void,
): void {
  const chunks: Buffer[] = [];
  res.on('data', (chunk: Buffer) => chunks.push(chunk));
  res.on('end', () => callback(null, Buffer.concat(chunks)));
  res.on('error', (err) => callback(err));
}

async function createSampleMp4Buffer(): Promise<Buffer> {
  const tmpPath = `/tmp/streamtube-e2e-${randomUUID()}.mp4`;
  await execFileAsync('ffmpeg', [
    '-y',
    '-f',
    'lavfi',
    '-i',
    'testsrc=duration=2:size=320x240:rate=24',
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=440:duration=2',
    '-c:v',
    'libx264',
    '-pix_fmt',
    'yuv420p',
    '-c:a',
    'aac',
    '-movflags',
    '+faststart',
    tmpPath,
  ]);
  try {
    return await readFile(tmpPath);
  } finally {
    await rm(tmpPath, { force: true });
  }
}

describe('Videos (e2e with real Postgres, MinIO, Redis, Worker, FFmpeg)', () => {
  let app: INestApplication<App>;
  let dataSource: DataSource;
  let storageService: StorageService;
  let throttlerStorage: ThrottlerStorageService;
  const createdKeys: string[] = [];
  const originalPublicEndpoint = process.env.S3_PUBLIC_ENDPOINT;

  beforeAll(async () => {
    process.env.S3_PUBLIC_ENDPOINT =
      process.env.S3_ENDPOINT || 'http://minio:9000';

    const moduleFixture = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleFixture.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
      }),
    );
    app.useGlobalFilters(
      new DomainExceptionFilter(),
      new ValidationExceptionFilter(),
    );
    await app.init();

    dataSource = moduleFixture.get(DataSource);
    storageService = moduleFixture.get(StorageService);
    throttlerStorage =
      moduleFixture.get<ThrottlerStorageService>(ThrottlerStorage);
  });

  beforeEach(async () => {
    await cleanAllTables(dataSource);
    throttlerStorage.storage.clear();
  });

  afterEach(async () => {
    while (createdKeys.length > 0) {
      await storageService
        .deleteObject(createdKeys.pop()!)
        .catch(() => undefined);
    }
  });

  afterAll(async () => {
    process.env.S3_PUBLIC_ENDPOINT = originalPublicEndpoint;
    await app.close();
  });

  async function registerAndLogin(email: string): Promise<string> {
    const password = 'Password123!';
    const authService = app.get(AuthService);
    const mailServiceInstance = (
      authService as unknown as {
        mailService: {
          sendConfirmationEmail: (
            email: string,
            name: string,
            token: string,
          ) => Promise<void>;
        };
      }
    ).mailService;

    let capturedToken = '';
    jest
      .spyOn(mailServiceInstance, 'sendConfirmationEmail')
      .mockImplementationOnce((_e, _n, token) => {
        capturedToken = token;
        return Promise.resolve();
      });

    await request(app.getHttpServer())
      .post('/auth/register')
      .send({ email, password })
      .expect(201);

    await request(app.getHttpServer())
      .get('/auth/confirm-email')
      .query({ token: capturedToken })
      .expect(204);

    const loginRes = await request(app.getHttpServer())
      .post('/auth/login')
      .send({ email, password })
      .expect(200);

    return (loginRes.body as { access_token: string }).access_token;
  }

  async function pollOwnerStatus(
    token: string,
    videoId: string,
    targetStatuses: VideoStatus[],
  ): Promise<any> {
    for (let i = 0; i < 40; i++) {
      const res = await request(app.getHttpServer())
        .get(`/videos/${videoId}/status`)
        .set('Authorization', `Bearer ${token}`)
        .expect(200);

      if (targetStatuses.includes(res.body.status as VideoStatus)) {
        return res.body;
      }
      await new Promise((r) => setTimeout(r, 250));
    }
    throw new Error(
      `Timed out waiting for video ${videoId} to reach ${targetStatuses.join('|')}`,
    );
  }

  it('rejects unauthenticated requests, >10GB uploads, unsupported MIME types, and supports 10GB initiation + abort', async () => {
    await request(app.getHttpServer())
      .post('/videos/uploads/initiate')
      .send({
        title: 'Anon',
        filename: 'a.mp4',
        mimeType: 'video/mp4',
        fileSizeBytes: 1024,
      })
      .expect(401);

    await request(app.getHttpServer()).get('/videos/my').expect(401);

    const token = await registerAndLogin('limits@example.com');

    await request(app.getHttpServer())
      .post('/videos/uploads/initiate')
      .set('Authorization', `Bearer ${token}`)
      .send({
        title: 'Over 10GB',
        filename: 'huge.mp4',
        mimeType: 'video/mp4',
        fileSizeBytes: 10_737_418_241,
      })
      .expect(400);

    const badMime = await request(app.getHttpServer())
      .post('/videos/uploads/initiate')
      .set('Authorization', `Bearer ${token}`)
      .send({
        title: 'Wrong Mime',
        filename: 'doc.pdf',
        mimeType: 'application/pdf',
        fileSizeBytes: 1024,
      })
      .expect(415);
    expect(badMime.body.error).toBe('VIDEO_UNSUPPORTED_MEDIA_TYPE');

    const tenGbInit = await request(app.getHttpServer())
      .post('/videos/uploads/initiate')
      .set('Authorization', `Bearer ${token}`)
      .send({
        title: 'Exact 10 GiB Metadata',
        filename: 'movie-10gb.mp4',
        mimeType: 'video/mp4',
        fileSizeBytes: 10_737_418_240,
      })
      .expect(201);

    expect(tenGbInit.body.status).toBe(VideoStatus.DRAFT);
    expect(tenGbInit.body.totalParts).toBe(1024);

    await request(app.getHttpServer())
      .post(`/videos/${tenGbInit.body.videoId}/uploads/abort`)
      .set('Authorization', `Bearer ${token}`)
      .expect(204);

    await request(app.getHttpServer())
      .get(`/videos/${tenGbInit.body.videoId}/status`)
      .set('Authorization', `Bearer ${token}`)
      .expect(404);
  });

  it('completes full lifecycle: draft -> direct MinIO PUT -> live worker -> ready -> 206 Range stream -> download -> thumbnail & ownership isolation', async () => {
    const ownerToken = await registerAndLogin('creator@example.com');
    const otherToken = await registerAndLogin('intruder@example.com');
    const mp4 = await createSampleMp4Buffer();

    const initRes = await request(app.getHttpServer())
      .post('/videos/uploads/initiate')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({
        title: 'StreamTube E2E Demo',
        description: 'End-to-end real stack playback',
        filename: 'demo.mp4',
        mimeType: 'video/mp4',
        fileSizeBytes: mp4.length,
      })
      .expect(201);

    const { videoId, slug, storageKey } = initRes.body as {
      videoId: string;
      slug: string;
      storageKey: string;
    };
    createdKeys.push(storageKey);

    expect(initRes.body.status).toBe(VideoStatus.DRAFT);
    expect(slug).toMatch(/^[A-Za-z0-9_-]{11}$/);

    // Public endpoints must hide draft videos
    await request(app.getHttpServer()).get(`/videos/${slug}`).expect(404);
    await request(app.getHttpServer())
      .get(`/videos/${slug}/stream`)
      .expect(404);

    // Non-owner receives 403
    const deniedStatus = await request(app.getHttpServer())
      .get(`/videos/${videoId}/status`)
      .set('Authorization', `Bearer ${otherToken}`)
      .expect(403);
    expect(deniedStatus.body.error).toBe('VIDEO_ACCESS_DENIED');

    // Request presigned part URL and PUT bytes directly to MinIO
    const partUrlRes = await request(app.getHttpServer())
      .post(`/videos/${videoId}/uploads/part-url`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ partNumber: 1 })
      .expect(200);

    const putRes = await fetch(partUrlRes.body.url as string, {
      method: 'PUT',
      body: new Uint8Array(mp4),
    });
    expect(putRes.status).toBe(200);
    const eTag = putRes.headers.get('etag')!;
    expect(eTag).toBeTruthy();

    // Complete upload -> processing
    const completeRes = await request(app.getHttpServer())
      .post(`/videos/${videoId}/uploads/complete`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ parts: [{ partNumber: 1, eTag }] })
      .expect(200);
    expect(completeRes.body.status).toBe(VideoStatus.PROCESSING);

    // Live video-worker processes MinIO object via FFmpeg and marks ready
    const readyStatus = await pollOwnerStatus(ownerToken, videoId, [
      VideoStatus.READY,
      VideoStatus.FAILED,
    ]);
    expect(readyStatus.status).toBe(VideoStatus.READY);
    expect(readyStatus.durationSeconds).toBeGreaterThan(1.5);
    expect(readyStatus.metadata?.videoCodec).toBe('h264');
    expect(readyStatus.thumbnailUrl).toBe(`/videos/${slug}/thumbnail`);

    const dbVideo = await dataSource
      .getRepository('videos')
      .findOneBy({ id: videoId });
    if (dbVideo?.thumbnail_key) {
      createdKeys.push(dbVideo.thumbnail_key as string);
    }

    // Owner listing includes ready video
    const myRes = await request(app.getHttpServer())
      .get('/videos/my')
      .set('Authorization', `Bearer ${ownerToken}`)
      .expect(200);
    expect(myRes.body).toHaveLength(1);
    expect(myRes.body[0].id).toBe(videoId);

    // Public metadata
    const publicMeta = await request(app.getHttpServer())
      .get(`/videos/${slug}`)
      .expect(200);
    expect(publicMeta.body.channel.nickname).toContain('creator');
    expect(publicMeta.body.streamUrl).toBe(`/videos/${slug}/stream`);

    // Public RFC 9110 206 Byte-Range streaming
    const rangeRes = await request(app.getHttpServer())
      .get(`/videos/${slug}/stream`)
      .set('Range', 'bytes=0-1023')
      .buffer(true)
      .parse(binaryParser)
      .expect(206);
    expect(rangeRes.headers['accept-ranges']).toBe('bytes');
    expect(rangeRes.headers['content-range']).toBe(
      `bytes 0-1023/${mp4.length}`,
    );
    expect(rangeRes.headers['content-length']).toBe('1024');
    expect((rangeRes.body as Buffer).equals(mp4.subarray(0, 1024))).toBe(true);

    // Out-of-bounds range -> 416
    const badRange = await request(app.getHttpServer())
      .get(`/videos/${slug}/stream`)
      .set('Range', `bytes=${mp4.length + 500}-`)
      .expect(416);
    expect(badRange.headers['content-range']).toBe(`bytes */${mp4.length}`);
    expect(badRange.body.error).toBe('INVALID_RANGE');

    // Public full download
    const downloadRes = await request(app.getHttpServer())
      .get(`/videos/${slug}/download`)
      .buffer(true)
      .parse(binaryParser)
      .expect(200);
    expect(downloadRes.headers['content-disposition']).toBe(
      `attachment; filename="${slug}.mp4"`,
    );
    expect((downloadRes.body as Buffer).equals(mp4)).toBe(true);

    // Public JPEG thumbnail
    const thumbRes = await request(app.getHttpServer())
      .get(`/videos/${slug}/thumbnail`)
      .buffer(true)
      .parse(binaryParser)
      .expect(200);
    expect(thumbRes.headers['content-type']).toBe('image/jpeg');
    const thumbBuf = thumbRes.body as Buffer;
    expect(thumbBuf[0]).toBe(0xff);
    expect(thumbBuf[1]).toBe(0xd8);
    expect(thumbBuf[2]).toBe(0xff);
  }, 60000);

  it('transitions corrupt video payload to failed and allows owner retry', async () => {
    const token = await registerAndLogin('corrupt@example.com');
    const corrupt = Buffer.from('not-actually-an-mp4-stream-payload');

    const initRes = await request(app.getHttpServer())
      .post('/videos/uploads/initiate')
      .set('Authorization', `Bearer ${token}`)
      .send({
        title: 'Corrupt Media',
        filename: 'corrupt.mp4',
        mimeType: 'video/mp4',
        fileSizeBytes: corrupt.length,
      })
      .expect(201);

    const { videoId, storageKey } = initRes.body as {
      videoId: string;
      storageKey: string;
    };
    createdKeys.push(storageKey);

    const partUrlRes = await request(app.getHttpServer())
      .post(`/videos/${videoId}/uploads/part-url`)
      .set('Authorization', `Bearer ${token}`)
      .send({ partNumber: 1 })
      .expect(200);

    const putRes = await fetch(partUrlRes.body.url as string, {
      method: 'PUT',
      body: new Uint8Array(corrupt),
    });
    const eTag = putRes.headers.get('etag')!;

    await request(app.getHttpServer())
      .post(`/videos/${videoId}/uploads/complete`)
      .set('Authorization', `Bearer ${token}`)
      .send({ parts: [{ partNumber: 1, eTag }] })
      .expect(200);

    const failedStatus = await pollOwnerStatus(token, videoId, [
      VideoStatus.FAILED,
      VideoStatus.READY,
    ]);
    expect(failedStatus.status).toBe(VideoStatus.FAILED);
    expect(failedStatus.processingError).toBeTruthy();

    const retryRes = await request(app.getHttpServer())
      .post(`/videos/${videoId}/retry-processing`)
      .set('Authorization', `Bearer ${token}`)
      .expect(202);
    expect(retryRes.body.status).toBe(VideoStatus.PROCESSING);

    // Allow worker second failure to settle before test cleanup deletes MinIO/DB rows
    const secondFailed = await pollOwnerStatus(token, videoId, [
      VideoStatus.FAILED,
    ]);
    expect(secondFailed.status).toBe(VideoStatus.FAILED);
  }, 60000);
});

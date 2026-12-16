import { BullModule, getQueueToken } from '@nestjs/bullmq';
import { Test, TestingModule } from '@nestjs/testing';
import { Job, Queue, UnrecoverableError } from 'bullmq';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFile, rm } from 'node:fs/promises';
import { promisify } from 'node:util';
import { DataSource, Repository } from 'typeorm';
import { Channel } from '../../channels/entities/channel.entity';
import { StorageService } from '../../storage/storage.service';
import { cleanAllTables } from '../../test/create-test-data-source';
import { User } from '../../users/entities/user.entity';
import { WorkerAppModule } from '../../worker-app.module';
import { Video } from '../entities/video.entity';
import { VideoStatus } from '../enums/video-status.enum';
import {
  VIDEO_PROCESSING_QUEUE,
  type VideoProcessingJobData,
} from './video-processing.constants';
import { VideoProcessingProcessor } from './video-processing.processor';
import { VideoProcessingProducer } from './video-processing.producer';

const execFileAsync = promisify(execFile);

async function createSampleMp4Buffer(): Promise<Buffer> {
  const tmpPath = `/tmp/streamtube-worker-test-${randomUUID()}.mp4`;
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

describe('VideoProcessingProcessor (integration with Postgres, MinIO, Redis, FFmpeg)', () => {
  let moduleRef: TestingModule;
  let dataSource: DataSource;
  let storageService: StorageService;
  let processor: VideoProcessingProcessor;
  let producer: VideoProcessingProducer;
  let queue: Queue<VideoProcessingJobData>;
  let userRepo: Repository<User>;
  let channelRepo: Repository<Channel>;
  let videoRepo: Repository<Video>;
  const createdKeys: string[] = [];

  beforeAll(async () => {
    moduleRef = await Test.createTestingModule({
      imports: [
        WorkerAppModule,
        BullModule.registerQueue({ name: VIDEO_PROCESSING_QUEUE }),
      ],
      providers: [VideoProcessingProducer],
    }).compile();

    await moduleRef.init();

    dataSource = moduleRef.get(DataSource);
    storageService = moduleRef.get(StorageService);
    processor = moduleRef.get(VideoProcessingProcessor);
    producer = moduleRef.get(VideoProcessingProducer);
    queue = moduleRef.get(getQueueToken(VIDEO_PROCESSING_QUEUE));

    userRepo = dataSource.getRepository(User);
    channelRepo = dataSource.getRepository(Channel);
    videoRepo = dataSource.getRepository(Video);
  });

  beforeEach(async () => {
    await cleanAllTables(dataSource);
  });

  afterEach(async () => {
    while (createdKeys.length > 0) {
      await storageService
        .deleteObject(createdKeys.pop()!)
        .catch(() => undefined);
    }
  });

  afterAll(async () => {
    if (moduleRef) {
      await moduleRef.close();
    }
  });

  async function seedProcessingVideo(
    suffix: string,
    payload: Buffer,
  ): Promise<Video> {
    const user = await userRepo.save(
      userRepo.create({
        email: `worker-${suffix}@example.com`,
        password: 'hash',
        is_confirmed: true,
      }),
    );
    const channel = await channelRepo.save(
      channelRepo.create({
        name: `Channel ${suffix}`,
        nickname: `ch_${suffix}_${Date.now()}`,
        user_id: user.id,
      }),
    );
    const videoId = randomUUID();
    const storageKey = `videos/${channel.id}/${videoId}/source.mp4`;
    createdKeys.push(storageKey);

    await storageService.putObjectBuffer(storageKey, payload, 'video/mp4');

    return videoRepo.save(
      videoRepo.create({
        id: videoId,
        channel_id: channel.id,
        slug: randomUUID().slice(0, 11),
        title: `Video ${suffix}`,
        status: VideoStatus.PROCESSING,
        storage_key: storageKey,
        mime_type: 'video/mp4',
        size_bytes: payload.length,
      }),
    );
  }

  it('processes valid MP4 from MinIO and updates Postgres video to ready with thumbnail', async () => {
    const mp4 = await createSampleMp4Buffer();
    const video = await seedProcessingVideo('ok', mp4);
    createdKeys.push(`thumbnails/${video.channel_id}/${video.id}/thumb.jpg`);

    const job = {
      data: {
        videoId: video.id,
        channelId: video.channel_id,
        storageKey: video.storage_key,
        mimeType: video.mime_type,
      },
      attemptsMade: 1,
      opts: { attempts: 3 },
    } as unknown as Job<VideoProcessingJobData>;

    await processor.process(job);

    const updated = await videoRepo.findOneByOrFail({ id: video.id });
    expect(updated.status).toBe(VideoStatus.READY);
    expect(updated.duration_seconds).toBeGreaterThan(1.5);
    expect(updated.metadata?.videoCodec).toBe('h264');
    expect(updated.thumbnail_key).toBe(
      `thumbnails/${video.channel_id}/${video.id}/thumb.jpg`,
    );

    const thumbHead = await storageService.headObject(updated.thumbnail_key!);
    expect(thumbHead.contentLength).toBeGreaterThan(500);
  });

  it('marks corrupt media as failed via UnrecoverableError', async () => {
    const video = await seedProcessingVideo(
      'bad',
      Buffer.from('corrupt-bytes-not-mp4'),
    );

    const job = {
      data: {
        videoId: video.id,
        channelId: video.channel_id,
        storageKey: video.storage_key,
        mimeType: video.mime_type,
      },
      attemptsMade: 1,
      opts: { attempts: 3 },
    } as unknown as Job<VideoProcessingJobData>;

    let caughtError: Error | undefined;
    try {
      await processor.process(job);
    } catch (err) {
      caughtError = err as Error;
    }

    expect(caughtError).toBeInstanceOf(UnrecoverableError);
    await processor.onFailed(job, caughtError!);

    const updated = await videoRepo.findOneByOrFail({ id: video.id });
    expect(updated.status).toBe(VideoStatus.FAILED);
    expect(updated.processing_error).toBeTruthy();
  });

  it('enqueues video processing job in real Redis BullMQ queue and completes asynchronously', async () => {
    const mp4 = await createSampleMp4Buffer();
    const video = await seedProcessingVideo('queue', mp4);
    createdKeys.push(`thumbnails/${video.channel_id}/${video.id}/thumb.jpg`);

    await producer.enqueueProcessing({
      videoId: video.id,
      channelId: video.channel_id,
      storageKey: video.storage_key,
      mimeType: video.mime_type,
    });

    const counts = await queue.getJobCounts();
    expect(
      counts.waiting + counts.active + counts.completed + counts.delayed,
    ).toBeGreaterThanOrEqual(1);

    // Wait for real BullMQ worker execution before teardown cleans DB/MinIO
    let processed: Video | null = null;
    for (let i = 0; i < 40; i++) {
      processed = await videoRepo.findOneBy({ id: video.id });
      if (processed?.status === VideoStatus.READY) break;
      await new Promise((r) => setTimeout(r, 250));
    }
    expect(processed?.status).toBe(VideoStatus.READY);
  });
});

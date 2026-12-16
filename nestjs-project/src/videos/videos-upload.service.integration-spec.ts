import { BullModule } from '@nestjs/bullmq';
import { ConfigModule, ConfigType } from '@nestjs/config';
import { Test, TestingModule } from '@nestjs/testing';
import { TypeOrmModule } from '@nestjs/typeorm';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFile, rm } from 'node:fs/promises';
import { promisify } from 'node:util';
import { DataSource, Repository } from 'typeorm';
import { ChannelsModule } from '../channels/channels.module';
import { ChannelsService } from '../channels/channels.service';
import { Channel } from '../channels/entities/channel.entity';
import databaseConfig from '../config/database.config';
import queueConfig from '../config/queue.config';
import storageConfig from '../config/storage.config';
import { StorageModule } from '../storage/storage.module';
import { StorageService } from '../storage/storage.service';
import { cleanAllTables } from '../test/create-test-data-source';
import { User } from '../users/entities/user.entity';
import { Video } from './entities/video.entity';
import { VideoStatus } from './enums/video-status.enum';
import { VIDEO_PROCESSING_QUEUE } from './queues/video-processing.constants';
import { VideoProcessingProducer } from './queues/video-processing.producer';
import { VideosUploadService } from './videos-upload.service';

const execFileAsync = promisify(execFile);

async function createSampleMp4Buffer(): Promise<Buffer> {
  const tmpPath = `/tmp/streamtube-upload-int-${randomUUID()}.mp4`;
  await execFileAsync('ffmpeg', [
    '-y',
    '-f',
    'lavfi',
    '-i',
    'testsrc=duration=1:size=160x120:rate=15',
    '-c:v',
    'libx264',
    '-pix_fmt',
    'yuv420p',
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

describe('VideosUploadService (integration with Postgres, MinIO, Redis)', () => {
  let moduleRef: TestingModule;
  let dataSource: DataSource;
  let channelsService: ChannelsService;
  let storageService: StorageService;
  let uploadService: VideosUploadService;
  let userRepo: Repository<User>;
  let videoRepo: Repository<Video>;
  const createdKeys: string[] = [];
  const originalPublicEndpoint = process.env.S3_PUBLIC_ENDPOINT;

  beforeAll(async () => {
    process.env.S3_PUBLIC_ENDPOINT =
      process.env.S3_ENDPOINT || 'http://minio:9000';

    moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({
          isGlobal: true,
          load: [databaseConfig, queueConfig, storageConfig],
        }),
        TypeOrmModule.forRootAsync({
          imports: [ConfigModule],
          inject: [databaseConfig.KEY],
          useFactory: (dbConfig: ConfigType<typeof databaseConfig>) => ({
            type: 'postgres',
            host: dbConfig.host,
            port: dbConfig.port,
            username: dbConfig.username,
            password: dbConfig.password,
            database: dbConfig.name,
            entities: [User, Channel, Video],
            synchronize: false,
          }),
        }),
        TypeOrmModule.forFeature([Video]),
        BullModule.forRootAsync({
          imports: [ConfigModule],
          inject: [queueConfig.KEY],
          useFactory: (qConfig: ConfigType<typeof queueConfig>) => ({
            connection: {
              host: qConfig.redisHost,
              port: qConfig.redisPort,
              password: qConfig.redisPassword,
              maxRetriesPerRequest: null,
            },
          }),
        }),
        BullModule.registerQueue({ name: VIDEO_PROCESSING_QUEUE }),
        ChannelsModule,
        StorageModule,
      ],
      providers: [VideoProcessingProducer, VideosUploadService],
    }).compile();

    await moduleRef.init();
    dataSource = moduleRef.get(DataSource);
    channelsService = moduleRef.get(ChannelsService);
    storageService = moduleRef.get(StorageService);
    uploadService = moduleRef.get(VideosUploadService);
    userRepo = dataSource.getRepository(User);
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
    process.env.S3_PUBLIC_ENDPOINT = originalPublicEndpoint;
    if (moduleRef) {
      await moduleRef.close();
    }
  });

  async function createConfirmedOwner(suffix: string): Promise<User> {
    const user = await userRepo.save(
      userRepo.create({
        email: `uploader-${suffix}@example.com`,
        password: 'hash',
        is_confirmed: true,
      }),
    );
    await channelsService.createChannel(user.id, user.email);
    return user;
  }

  it('initiates draft, issues presigned part URL, completes upload to MinIO, and triggers worker processing', async () => {
    const owner = await createConfirmedOwner('ok');
    const mp4 = await createSampleMp4Buffer();

    const initiated = await uploadService.initiateUpload(owner.id, {
      title: 'Integration Upload',
      filename: 'clip.mp4',
      mimeType: 'video/mp4',
      fileSizeBytes: mp4.length,
    });
    expect(initiated.status).toBe(VideoStatus.DRAFT);
    createdKeys.push(initiated.storageKey);

    const part = await uploadService.getPartUploadUrl(
      owner.id,
      initiated.videoId,
      { partNumber: 1 },
    );

    const putRes = await fetch(part.url, {
      method: 'PUT',
      body: new Uint8Array(mp4),
    });
    expect(putRes.status).toBe(200);
    const eTag = putRes.headers.get('etag')!;

    const completed = await uploadService.completeUpload(
      owner.id,
      initiated.videoId,
      { parts: [{ partNumber: 1, eTag }] },
    );
    expect(completed.status).toBe(VideoStatus.PROCESSING);
    expect(completed.sizeBytes).toBe(mp4.length);

    // Wait for live video-worker container to finish before cleanAllTables
    let updated: Video | null = null;
    for (let i = 0; i < 40; i++) {
      updated = await videoRepo.findOneBy({ id: initiated.videoId });
      if (updated?.status === VideoStatus.READY) break;
      await new Promise((r) => setTimeout(r, 250));
    }
    expect(updated?.status).toBe(VideoStatus.READY);
    if (updated?.thumbnail_key) {
      createdKeys.push(updated.thumbnail_key);
    }
  });

  it('aborts draft upload and deletes draft DB row', async () => {
    const owner = await createConfirmedOwner('abort');
    const initiated = await uploadService.initiateUpload(owner.id, {
      title: 'Aborted Upload',
      filename: 'abort.mp4',
      mimeType: 'video/mp4',
      fileSizeBytes: 1024,
    });

    await uploadService.abortUpload(owner.id, initiated.videoId);

    const remaining = await videoRepo.findOneBy({ id: initiated.videoId });
    expect(remaining).toBeNull();
  });
});

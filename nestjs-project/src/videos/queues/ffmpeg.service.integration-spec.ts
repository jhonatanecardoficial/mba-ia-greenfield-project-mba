import { ConfigModule } from '@nestjs/config';
import { Test, TestingModule } from '@nestjs/testing';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFile, rm } from 'node:fs/promises';
import { promisify } from 'node:util';
import storageConfig from '../../config/storage.config';
import { StorageService } from '../../storage/storage.service';
import { FfmpegService, InvalidVideoMediaError } from './ffmpeg.service';

const execFileAsync = promisify(execFile);

async function createSampleMp4Buffer(): Promise<Buffer> {
  const tmpPath = `/tmp/streamtube-test-${randomUUID()}.mp4`;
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

describe('FfmpegService (integration with FFmpeg + MinIO)', () => {
  let moduleRef: TestingModule;
  let storageService: StorageService;
  let ffmpegService: FfmpegService;
  const createdKeys: string[] = [];

  beforeAll(async () => {
    moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({
          isGlobal: true,
          load: [storageConfig],
        }),
      ],
      providers: [StorageService, FfmpegService],
    }).compile();

    storageService = moduleRef.get(StorageService);
    ffmpegService = moduleRef.get(FfmpegService);
  });

  afterEach(async () => {
    while (createdKeys.length > 0) {
      await storageService
        .deleteObject(createdKeys.pop()!)
        .catch(() => undefined);
    }
  });

  afterAll(async () => {
    await moduleRef.close();
  });

  it('probes duration/metadata and captures a JPEG thumbnail via MinIO presigned URL', async () => {
    const mp4Buffer = await createSampleMp4Buffer();
    const key = `integration-tests/${randomUUID()}/sample.mp4`;
    createdKeys.push(key);

    await storageService.putObjectBuffer(key, mp4Buffer, 'video/mp4');
    const url = await storageService.getPresignedInternalGetUrl(key);

    const { durationSeconds, metadata } =
      await ffmpegService.extractMetadata(url);
    expect(durationSeconds).toBeGreaterThan(1.5);
    expect(metadata.width).toBe(320);
    expect(metadata.height).toBe(240);
    expect(metadata.videoCodec).toBe('h264');
    expect(metadata.hasAudio).toBe(true);

    const thumb = await ffmpegService.generateThumbnail(url, durationSeconds);
    expect(thumb.length).toBeGreaterThan(500);
    expect(thumb[0]).toBe(0xff);
    expect(thumb[1]).toBe(0xd8);
    expect(thumb[2]).toBe(0xff);
  });

  it('rejects non-video random bytes with InvalidVideoMediaError', async () => {
    const key = `integration-tests/${randomUUID()}/corrupt.mp4`;
    createdKeys.push(key);

    await storageService.putObjectBuffer(
      key,
      Buffer.from('not-a-valid-video-payload'),
      'video/mp4',
    );
    const url = await storageService.getPresignedInternalGetUrl(key);

    await expect(ffmpegService.extractMetadata(url)).rejects.toThrow(
      InvalidVideoMediaError,
    );
  });
});

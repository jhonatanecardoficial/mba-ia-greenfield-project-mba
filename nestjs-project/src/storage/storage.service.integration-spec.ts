import { ConfigModule } from '@nestjs/config';
import { Test, TestingModule } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import storageConfig from '../config/storage.config';
import { VideoNotFoundException } from '../common/exceptions/domain.exception';
import { StorageService } from './storage.service';

async function readStreamToBuffer(
  stream: NodeJS.ReadableStream,
): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

describe('StorageService (integration with MinIO)', () => {
  let moduleRef: TestingModule;
  let storageService: StorageService;
  const createdKeys: string[] = [];
  const originalPublicEndpoint = process.env.S3_PUBLIC_ENDPOINT;

  beforeAll(async () => {
    process.env.S3_PUBLIC_ENDPOINT =
      process.env.S3_ENDPOINT || 'http://minio:9000';

    moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({
          isGlobal: true,
          load: [storageConfig],
        }),
      ],
      providers: [StorageService],
    }).compile();

    storageService = moduleRef.get(StorageService);
  });

  afterEach(async () => {
    while (createdKeys.length > 0) {
      const key = createdKeys.pop()!;
      await storageService.deleteObject(key).catch(() => undefined);
    }
  });

  afterAll(async () => {
    process.env.S3_PUBLIC_ENDPOINT = originalPublicEndpoint;
    await moduleRef.close();
  });

  it('runs real multipart upload via presigned PUT URL, headObject, and byte-range getObjectStream', async () => {
    const key = `integration-tests/${randomUUID()}/source.mp4`;
    createdKeys.push(key);
    const payload = Buffer.from('StreamTube-MinIO-Range-Integration-Payload');

    const uploadId = await storageService.createMultipartUpload(
      key,
      'video/mp4',
    );
    const partUrl = await storageService.getPresignedUploadPartUrl(
      key,
      uploadId,
      1,
    );

    const putResponse = await fetch(partUrl, {
      method: 'PUT',
      body: payload,
    });
    expect(putResponse.status).toBe(200);
    const eTag = putResponse.headers.get('etag');
    expect(eTag).toBeTruthy();

    await storageService.completeMultipartUpload(key, uploadId, [
      { partNumber: 1, eTag: eTag! },
    ]);

    const head = await storageService.headObject(key);
    expect(head.contentLength).toBe(payload.length);

    const rangeResult = await storageService.getObjectStream(key, {
      start: 0,
      end: 9,
    });
    const slice = await readStreamToBuffer(rangeResult.stream);
    expect(slice.toString()).toBe('StreamTube');
  });

  it('uploads buffer and deletes object cleanly', async () => {
    const key = `integration-tests/${randomUUID()}/thumb.jpg`;
    createdKeys.push(key);
    const bytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);

    await storageService.putObjectBuffer(key, bytes, 'image/jpeg');
    const head = await storageService.headObject(key);
    expect(head.contentLength).toBe(bytes.length);

    await storageService.deleteObject(key);
    await expect(storageService.headObject(key)).rejects.toThrow(
      VideoNotFoundException,
    );
  });
});

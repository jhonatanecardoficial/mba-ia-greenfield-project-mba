import {
  CompleteMultipartUploadCommand,
  CreateMultipartUploadCommand,
  HeadObjectCommand,
} from '@aws-sdk/client-s3';
import {
  StorageOperationFailedException,
  UploadCompletionFailedException,
  UploadSessionNotFoundException,
  VideoNotFoundException,
} from '../common/exceptions/domain.exception';
import { StorageService } from './storage.service';

describe('StorageService (unit)', () => {
  const config = {
    endpoint: 'http://minio:9000',
    publicEndpoint: 'http://localhost:9000',
    region: 'us-east-1',
    accessKeyId: 'streamtube',
    secretAccessKey: 'streamtube123',
    bucket: 'streamtube-videos',
    presignedUrlExpiresSeconds: 3600,
    maxFileSizeBytes: 10737418240,
    uploadPartSizeBytes: 10485760,
    streamChunkBytes: 2097152,
  };

  let service: StorageService;

  beforeEach(() => {
    service = new StorageService(config);
  });

  afterEach(() => {
    service.onModuleDestroy();
  });

  it('uses publicEndpoint for presigned upload part URLs and internal endpoint for internal GET URLs', async () => {
    const partUrl = await service.getPresignedUploadPartUrl(
      'videos/ch/vid/source.mp4',
      'upload-123',
      1,
    );
    const internalUrl = await service.getPresignedInternalGetUrl(
      'videos/ch/vid/source.mp4',
    );

    expect(partUrl).toContain('http://localhost:9000/streamtube-videos/');
    expect(partUrl).toContain('partNumber=1');
    expect(internalUrl).toContain('http://minio:9000/streamtube-videos/');
  });

  it('sorts multipart parts ascending by partNumber on completion', async () => {
    const internalClient = (service as unknown as { internalClient: any })
      .internalClient;
    const sendSpy = jest
      .spyOn(internalClient, 'send')
      .mockResolvedValueOnce({});

    await service.completeMultipartUpload('videos/ch/vid/source.mp4', 'up-1', [
      { partNumber: 3, eTag: ' "etag3" ' },
      { partNumber: 1, eTag: '"etag1"' },
      { partNumber: 2, eTag: '"etag2"' },
    ]);

    expect(sendSpy).toHaveBeenCalledTimes(1);
    const command = sendSpy.mock.calls[0][0] as CompleteMultipartUploadCommand;
    expect(command).toBeInstanceOf(CompleteMultipartUploadCommand);
    expect(command.input.MultipartUpload?.Parts).toEqual([
      { PartNumber: 1, ETag: '"etag1"' },
      { PartNumber: 2, ETag: '"etag2"' },
      { PartNumber: 3, ETag: '"etag3"' },
    ]);
  });

  it('maps S3 upload and missing key errors to DomainExceptions', async () => {
    const internalClient = (service as unknown as { internalClient: any })
      .internalClient;

    jest
      .spyOn(internalClient, 'send')
      .mockRejectedValueOnce(
        Object.assign(new Error(), { name: 'NoSuchUpload' }),
      );
    await expect(
      service.completeMultipartUpload('k', 'missing-up', [
        { partNumber: 1, eTag: '"e1"' },
      ]),
    ).rejects.toThrow(UploadSessionNotFoundException);

    jest
      .spyOn(internalClient, 'send')
      .mockRejectedValueOnce(
        Object.assign(new Error(), { name: 'InvalidPart' }),
      );
    await expect(
      service.completeMultipartUpload('k', 'up', [
        { partNumber: 1, eTag: '"bad"' },
      ]),
    ).rejects.toThrow(UploadCompletionFailedException);

    jest.spyOn(internalClient, 'send').mockRejectedValueOnce(
      Object.assign(new Error(), {
        name: 'NotFound',
        $metadata: { httpStatusCode: 404 },
      }),
    );
    await expect(service.headObject('missing')).rejects.toThrow(
      VideoNotFoundException,
    );

    jest
      .spyOn(internalClient, 'send')
      .mockResolvedValueOnce({ UploadId: undefined });
    await expect(
      service.createMultipartUpload('k', 'video/mp4'),
    ).rejects.toThrow(StorageOperationFailedException);
  });

  it('invokes CreateMultipartUploadCommand and HeadObjectCommand on internalClient', async () => {
    const internalClient = (service as unknown as { internalClient: any })
      .internalClient;
    const sendSpy = jest
      .spyOn(internalClient, 'send')
      .mockResolvedValueOnce({ UploadId: 'up-abc' })
      .mockResolvedValueOnce({ ContentLength: 1024, ContentType: 'video/mp4' });

    const uploadId = await service.createMultipartUpload(
      'videos/ch/vid/source.mp4',
      'video/mp4',
    );
    const head = await service.headObject('videos/ch/vid/source.mp4');

    expect(uploadId).toBe('up-abc');
    expect(head).toEqual({ contentLength: 1024, contentType: 'video/mp4' });
    expect(sendSpy.mock.calls[0][0]).toBeInstanceOf(
      CreateMultipartUploadCommand,
    );
    expect(sendSpy.mock.calls[1][0]).toBeInstanceOf(HeadObjectCommand);
  });
});

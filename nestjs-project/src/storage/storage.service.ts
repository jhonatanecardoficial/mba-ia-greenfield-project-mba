import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CreateMultipartUploadCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
  UploadPartCommand,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { Inject, Injectable, OnModuleDestroy } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { Readable } from 'node:stream';
import {
  StorageOperationFailedException,
  UploadCompletionFailedException,
  UploadSessionNotFoundException,
  VideoNotFoundException,
} from '../common/exceptions/domain.exception';
import storageConfig from '../config/storage.config';

export interface CompletedPartInput {
  partNumber: number;
  eTag: string;
}

export interface HeadObjectResult {
  contentLength: number;
  contentType?: string;
}

export interface ObjectStreamResult {
  stream: Readable;
  contentLength?: number;
  contentRange?: string;
  contentType?: string;
}

function getS3ErrorName(err: unknown): string | undefined {
  if (typeof err === 'object' && err !== null && 'name' in err) {
    return String((err as { name: unknown }).name);
  }
  return undefined;
}

function getS3ErrorStatus(err: unknown): number | undefined {
  if (
    typeof err === 'object' &&
    err !== null &&
    '$metadata' in err &&
    typeof (err as { $metadata: unknown }).$metadata === 'object' &&
    (err as { $metadata: { httpStatusCode?: unknown } }).$metadata !== null
  ) {
    const code = (err as { $metadata: { httpStatusCode?: unknown } }).$metadata
      .httpStatusCode;
    return typeof code === 'number' ? code : undefined;
  }
  return undefined;
}

@Injectable()
export class StorageService implements OnModuleDestroy {
  private readonly internalClient: S3Client;
  private readonly publicSigningClient: S3Client;
  private readonly bucket: string;
  private readonly presignedUrlExpiresSeconds: number;

  constructor(
    @Inject(storageConfig.KEY)
    private readonly config: ConfigType<typeof storageConfig>,
  ) {
    this.bucket = config.bucket;
    this.presignedUrlExpiresSeconds = config.presignedUrlExpiresSeconds;

    const baseClientConfig = {
      region: config.region,
      credentials: {
        accessKeyId: config.accessKeyId,
        secretAccessKey: config.secretAccessKey,
      },
      forcePathStyle: true,
      requestChecksumCalculation: 'WHEN_REQUIRED' as const,
      responseChecksumValidation: 'WHEN_REQUIRED' as const,
    };

    this.internalClient = new S3Client({
      ...baseClientConfig,
      endpoint: config.endpoint,
    });

    this.publicSigningClient = new S3Client({
      ...baseClientConfig,
      endpoint: config.publicEndpoint,
    });
  }

  onModuleDestroy(): void {
    this.internalClient.destroy();
    this.publicSigningClient.destroy();
  }

  async createMultipartUpload(
    key: string,
    contentType: string,
  ): Promise<string> {
    try {
      const response = await this.internalClient.send(
        new CreateMultipartUploadCommand({
          Bucket: this.bucket,
          Key: key,
          ContentType: contentType,
        }),
      );
      if (!response.UploadId) {
        throw new StorageOperationFailedException(
          'Storage did not return an uploadId',
        );
      }
      return response.UploadId;
    } catch (err) {
      if (err instanceof StorageOperationFailedException) throw err;
      throw new StorageOperationFailedException(
        'Failed to initiate multipart upload',
      );
    }
  }

  async getPresignedUploadPartUrl(
    key: string,
    uploadId: string,
    partNumber: number,
  ): Promise<string> {
    try {
      return await getSignedUrl(
        this.publicSigningClient,
        new UploadPartCommand({
          Bucket: this.bucket,
          Key: key,
          UploadId: uploadId,
          PartNumber: partNumber,
        }),
        { expiresIn: this.presignedUrlExpiresSeconds },
      );
    } catch {
      throw new StorageOperationFailedException(
        'Failed to generate presigned upload part URL',
      );
    }
  }

  async completeMultipartUpload(
    key: string,
    uploadId: string,
    parts: CompletedPartInput[],
  ): Promise<void> {
    const sortedParts = parts
      .slice()
      .sort((a, b) => a.partNumber - b.partNumber)
      .map((part) => ({
        PartNumber: part.partNumber,
        ETag: part.eTag.trim(),
      }));

    try {
      await this.internalClient.send(
        new CompleteMultipartUploadCommand({
          Bucket: this.bucket,
          Key: key,
          UploadId: uploadId,
          MultipartUpload: {
            Parts: sortedParts,
          },
        }),
      );
    } catch (err) {
      const name = getS3ErrorName(err);
      if (name === 'NoSuchUpload') {
        throw new UploadSessionNotFoundException();
      }
      if (
        name === 'InvalidPart' ||
        name === 'InvalidPartOrder' ||
        name === 'EntityTooSmall' ||
        name === 'MalformedXML'
      ) {
        throw new UploadCompletionFailedException();
      }
      throw new StorageOperationFailedException(
        'Failed to complete multipart upload',
      );
    }
  }

  async abortMultipartUpload(key: string, uploadId: string): Promise<void> {
    try {
      await this.internalClient.send(
        new AbortMultipartUploadCommand({
          Bucket: this.bucket,
          Key: key,
          UploadId: uploadId,
        }),
      );
    } catch (err) {
      const name = getS3ErrorName(err);
      if (name === 'NoSuchUpload') {
        return;
      }
      throw new StorageOperationFailedException(
        'Failed to abort multipart upload',
      );
    }
  }

  async headObject(key: string): Promise<HeadObjectResult> {
    try {
      const head = await this.internalClient.send(
        new HeadObjectCommand({
          Bucket: this.bucket,
          Key: key,
        }),
      );
      return {
        contentLength: head.ContentLength ?? 0,
        contentType: head.ContentType,
      };
    } catch (err) {
      const name = getS3ErrorName(err);
      const status = getS3ErrorStatus(err);
      if (name === 'NoSuchKey' || name === 'NotFound' || status === 404) {
        throw new VideoNotFoundException();
      }
      throw new StorageOperationFailedException(
        'Failed to inspect stored object metadata',
      );
    }
  }

  async getPresignedInternalGetUrl(
    key: string,
    expiresInSeconds = 900,
  ): Promise<string> {
    try {
      return await getSignedUrl(
        this.internalClient,
        new GetObjectCommand({
          Bucket: this.bucket,
          Key: key,
        }),
        { expiresIn: expiresInSeconds },
      );
    } catch {
      throw new StorageOperationFailedException(
        'Failed to generate internal presigned download URL',
      );
    }
  }

  async getObjectStream(
    key: string,
    range?: { start: number; end: number },
  ): Promise<ObjectStreamResult> {
    try {
      const response = await this.internalClient.send(
        new GetObjectCommand({
          Bucket: this.bucket,
          Key: key,
          ...(range !== undefined && {
            Range: `bytes=${range.start}-${range.end}`,
          }),
        }),
      );
      if (!response.Body) {
        throw new StorageOperationFailedException(
          'Storage returned an empty object body',
        );
      }
      return {
        stream: response.Body as Readable,
        contentLength: response.ContentLength,
        contentRange: response.ContentRange,
        contentType: response.ContentType,
      };
    } catch (err) {
      if (err instanceof StorageOperationFailedException) throw err;
      const name = getS3ErrorName(err);
      const status = getS3ErrorStatus(err);
      if (name === 'NoSuchKey' || name === 'NotFound' || status === 404) {
        throw new VideoNotFoundException();
      }
      throw new StorageOperationFailedException('Failed to stream object');
    }
  }

  async putObjectBuffer(
    key: string,
    body: Buffer,
    contentType: string,
  ): Promise<void> {
    try {
      await this.internalClient.send(
        new PutObjectCommand({
          Bucket: this.bucket,
          Key: key,
          Body: body,
          ContentType: contentType,
        }),
      );
    } catch {
      throw new StorageOperationFailedException('Failed to store object');
    }
  }

  async deleteObject(key: string): Promise<void> {
    try {
      await this.internalClient.send(
        new DeleteObjectCommand({
          Bucket: this.bucket,
          Key: key,
        }),
      );
    } catch {
      throw new StorageOperationFailedException('Failed to delete object');
    }
  }
}

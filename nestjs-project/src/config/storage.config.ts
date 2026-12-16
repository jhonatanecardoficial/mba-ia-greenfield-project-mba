import { registerAs } from '@nestjs/config';

const DEFAULT_MAX_FILE_SIZE_BYTES = 10 * 1024 * 1024 * 1024; // 10 GiB
const DEFAULT_UPLOAD_PART_SIZE_BYTES = 10 * 1024 * 1024; // 10 MiB
const DEFAULT_STREAM_CHUNK_BYTES = 2 * 1024 * 1024; // 2 MiB

export default registerAs('storage', () => {
  const endpoint = process.env.S3_ENDPOINT || 'http://minio:9000';
  return {
    endpoint,
    publicEndpoint: process.env.S3_PUBLIC_ENDPOINT || endpoint,
    region: process.env.S3_REGION || 'us-east-1',
    accessKeyId: process.env.S3_ACCESS_KEY || 'streamtube',
    secretAccessKey: process.env.S3_SECRET_KEY || 'streamtube123',
    bucket: process.env.S3_BUCKET || 'streamtube-videos',
    presignedUrlExpiresSeconds: parseInt(
      process.env.S3_PRESIGNED_EXPIRES_SECONDS || '3600',
      10,
    ),
    maxFileSizeBytes: parseInt(
      process.env.VIDEO_MAX_SIZE_BYTES || String(DEFAULT_MAX_FILE_SIZE_BYTES),
      10,
    ),
    uploadPartSizeBytes: parseInt(
      process.env.VIDEO_UPLOAD_PART_SIZE_BYTES ||
        String(DEFAULT_UPLOAD_PART_SIZE_BYTES),
      10,
    ),
    streamChunkBytes: parseInt(
      process.env.VIDEO_STREAM_CHUNK_BYTES ||
        String(DEFAULT_STREAM_CHUNK_BYTES),
      10,
    ),
  };
});

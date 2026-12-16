import { Injectable } from '@nestjs/common';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { VideoMetadata } from '../interfaces/video-metadata.interface';

const execFileAsync = promisify(execFile);

const FFPROBE_TIMEOUT_MS = 60_000;
const FFMPEG_TIMEOUT_MS = 60_000;
const MAX_EXEC_BUFFER_BYTES = 10 * 1024 * 1024;

export class InvalidVideoMediaError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidVideoMediaError';
  }
}

interface FfprobeStream {
  codec_type?: string;
  codec_name?: string;
  width?: number;
  height?: number;
  avg_frame_rate?: string;
  r_frame_rate?: string;
  duration?: string;
}

interface FfprobeOutput {
  streams?: FfprobeStream[];
  format?: {
    duration?: string;
    bit_rate?: string;
    format_name?: string;
  };
}

function parseFrameRate(rawRate?: string): number | null {
  if (!rawRate) return null;
  const parts = rawRate.split('/');
  if (parts.length === 2) {
    const num = Number(parts[0]);
    const den = Number(parts[1]);
    if (Number.isFinite(num) && Number.isFinite(den) && den > 0) {
      return Number((num / den).toFixed(2));
    }
    return null;
  }
  const numeric = Number(rawRate);
  return Number.isFinite(numeric) && numeric > 0
    ? Number(numeric.toFixed(2))
    : null;
}

function isTransientNetworkError(err: unknown): boolean {
  const errObj = err as { code?: unknown; stderr?: unknown } | null;
  const code = typeof errObj?.code === 'string' ? errObj.code : '';
  const stderr = Buffer.isBuffer(errObj?.stderr)
    ? errObj.stderr.toString('utf8')
    : typeof errObj?.stderr === 'string'
      ? errObj.stderr
      : '';
  const target = `${code}\n${stderr}`;
  return /ECONNREFUSED|ECONNRESET|ETIMEDOUT|Connection refused|Server returned 5|HTTP error 50[234]/i.test(
    target,
  );
}

@Injectable()
export class FfmpegService {
  async extractMetadata(
    inputUrl: string,
  ): Promise<{ durationSeconds: number; metadata: VideoMetadata }> {
    let stdout: string;
    try {
      const result = await execFileAsync(
        'ffprobe',
        [
          '-v',
          'quiet',
          '-print_format',
          'json',
          '-show_format',
          '-show_streams',
          inputUrl,
        ],
        {
          timeout: FFPROBE_TIMEOUT_MS,
          maxBuffer: MAX_EXEC_BUFFER_BYTES,
        },
      );
      stdout = String(result.stdout);
    } catch (err) {
      if (isTransientNetworkError(err)) {
        throw err;
      }
      throw new InvalidVideoMediaError('Unable to probe video media stream');
    }

    let parsed: FfprobeOutput;
    try {
      parsed = JSON.parse(stdout) as FfprobeOutput;
    } catch {
      throw new InvalidVideoMediaError('Invalid JSON metadata from ffprobe');
    }

    const streams = parsed.streams ?? [];
    const videoStream = streams.find((s) => s.codec_type === 'video');
    if (!videoStream) {
      throw new InvalidVideoMediaError('No video stream found in media file');
    }

    const audioStream = streams.find((s) => s.codec_type === 'audio');
    const rawDuration = parsed.format?.duration ?? videoStream.duration;
    const durationSeconds = Number(rawDuration);

    if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) {
      throw new InvalidVideoMediaError('Invalid or missing video duration');
    }

    const rawBitrate = parsed.format?.bit_rate
      ? Number(parsed.format.bit_rate)
      : NaN;

    const metadata: VideoMetadata = {
      width: videoStream.width ?? 0,
      height: videoStream.height ?? 0,
      videoCodec: videoStream.codec_name ?? 'unknown',
      audioCodec: audioStream?.codec_name ?? null,
      fps:
        parseFrameRate(videoStream.avg_frame_rate) ??
        parseFrameRate(videoStream.r_frame_rate),
      bitrate: Number.isFinite(rawBitrate) ? rawBitrate : null,
      formatName: parsed.format?.format_name ?? 'unknown',
      hasAudio: Boolean(audioStream),
    };

    return {
      durationSeconds: Number(durationSeconds.toFixed(3)),
      metadata,
    };
  }

  async generateThumbnail(
    inputUrl: string,
    durationSeconds: number,
  ): Promise<Buffer> {
    const seekSeconds =
      durationSeconds > 1
        ? Math.min(durationSeconds * 0.1, Math.max(0, durationSeconds - 0.5))
        : 0;

    let buffer = await this.captureFrameAt(inputUrl, seekSeconds);
    if (buffer.length === 0 && seekSeconds > 0) {
      buffer = await this.captureFrameAt(inputUrl, 0);
    }

    if (buffer.length === 0) {
      throw new InvalidVideoMediaError('Failed to extract thumbnail frame');
    }
    return buffer;
  }

  private async captureFrameAt(
    inputUrl: string,
    seekSeconds: number,
  ): Promise<Buffer> {
    try {
      const result = await execFileAsync(
        'ffmpeg',
        [
          '-ss',
          seekSeconds.toFixed(2),
          '-i',
          inputUrl,
          '-frames:v',
          '1',
          '-vf',
          'scale=640:-2',
          '-f',
          'image2pipe',
          '-vcodec',
          'mjpeg',
          'pipe:1',
        ],
        {
          encoding: 'buffer',
          timeout: FFMPEG_TIMEOUT_MS,
          maxBuffer: MAX_EXEC_BUFFER_BYTES,
        },
      );
      return Buffer.isBuffer(result.stdout)
        ? result.stdout
        : Buffer.from(result.stdout);
    } catch (err) {
      if (isTransientNetworkError(err)) {
        throw err;
      }
      throw new InvalidVideoMediaError('FFmpeg failed to capture thumbnail');
    }
  }
}

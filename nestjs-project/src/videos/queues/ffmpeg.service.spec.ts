import { execFile } from 'node:child_process';
import { FfmpegService, InvalidVideoMediaError } from './ffmpeg.service';

jest.mock('node:child_process', () => ({
  execFile: jest.fn(),
}));

const mockedExecFile = execFile as unknown as jest.Mock;

describe('FfmpegService (unit)', () => {
  let service: FfmpegService;

  beforeEach(() => {
    service = new FfmpegService();
    mockedExecFile.mockReset();
  });

  it('extracts duration and video/audio metadata from ffprobe JSON', async () => {
    mockedExecFile.mockImplementationOnce(
      (
        _cmd: string,
        _args: string[],
        _opts: unknown,
        cb: (
          err: Error | null,
          res: { stdout: string; stderr: string },
        ) => void,
      ) => {
        cb(null, {
          stdout: JSON.stringify({
            format: {
              duration: '12.3456',
              bit_rate: '1500000',
              format_name: 'mov,mp4,m4a,3gp,3g2,mj2',
            },
            streams: [
              {
                codec_type: 'video',
                codec_name: 'h264',
                width: 1280,
                height: 720,
                avg_frame_rate: '30000/1001',
              },
              {
                codec_type: 'audio',
                codec_name: 'aac',
              },
            ],
          }),
          stderr: '',
        });
      },
    );

    const result = await service.extractMetadata('http://minio:9000/test.mp4');

    expect(result.durationSeconds).toBe(12.346);
    expect(result.metadata).toEqual({
      width: 1280,
      height: 720,
      videoCodec: 'h264',
      audioCodec: 'aac',
      fps: 29.97,
      bitrate: 1500000,
      formatName: 'mov,mp4,m4a,3gp,3g2,mj2',
      hasAudio: true,
    });
  });

  it('throws InvalidVideoMediaError when no video stream is present', async () => {
    mockedExecFile.mockImplementationOnce(
      (
        _cmd: string,
        _args: string[],
        _opts: unknown,
        cb: (
          err: Error | null,
          res: { stdout: string; stderr: string },
        ) => void,
      ) => {
        cb(null, {
          stdout: JSON.stringify({
            format: { duration: '5.0' },
            streams: [{ codec_type: 'audio', codec_name: 'mp3' }],
          }),
          stderr: '',
        });
      },
    );

    await expect(
      service.extractMetadata('http://minio:9000/audio.mp3'),
    ).rejects.toThrow(InvalidVideoMediaError);
  });

  it('retries thumbnail capture at seek 0 when initial 10% seek returns empty buffer', async () => {
    const jpegBytes = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
    mockedExecFile
      .mockImplementationOnce(
        (
          _cmd: string,
          _args: string[],
          _opts: unknown,
          cb: (
            err: Error | null,
            res: { stdout: Buffer; stderr: Buffer },
          ) => void,
        ) => {
          cb(null, { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) });
        },
      )
      .mockImplementationOnce(
        (
          _cmd: string,
          args: string[],
          _opts: unknown,
          cb: (
            err: Error | null,
            res: { stdout: Buffer; stderr: Buffer },
          ) => void,
        ) => {
          expect(args).toContain('0.00');
          cb(null, { stdout: jpegBytes, stderr: Buffer.alloc(0) });
        },
      );

    const thumb = await service.generateThumbnail(
      'http://minio:9000/test.mp4',
      10,
    );
    expect(thumb.equals(jpegBytes)).toBe(true);
    expect(mockedExecFile).toHaveBeenCalledTimes(2);
  });
});

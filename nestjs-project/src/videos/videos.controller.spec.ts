import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { HttpStatus } from '@nestjs/common';
import type { Response } from 'express';
import { VideosController } from './videos.controller';
import { VideosUploadService } from './videos-upload.service';
import { VideosService } from './videos.service';

class MockResponse extends EventEmitter {
  statusCode = 200;
  headers: Record<string, string> = {};
  chunks: Buffer[] = [];
  headersSent = false;
  ended = false;

  status(code: number): this {
    this.statusCode = code;
    return this;
  }

  setHeader(name: string, value: string): void {
    this.headers[name] = value;
  }

  write(chunk: Buffer | string): boolean {
    this.headersSent = true;
    this.chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    return true;
  }

  end(): this {
    this.ended = true;
    this.emit('finish');
    return this;
  }
}

describe('VideosController (unit)', () => {
  let controller: VideosController;
  let uploadService: jest.Mocked<VideosUploadService>;
  let videosService: jest.Mocked<VideosService>;

  beforeEach(() => {
    uploadService = {} as unknown as jest.Mocked<VideosUploadService>;
    videosService = {
      openVideoStream: jest.fn(),
      openVideoDownload: jest.fn(),
      openThumbnailStream: jest.fn(),
    } as unknown as jest.Mocked<VideosService>;

    controller = new VideosController(uploadService, videosService);
  });

  it('sets 206 Partial Content headers on Range stream requests', async () => {
    const stream = Readable.from([Buffer.from('0123456789')]);
    videosService.openVideoStream.mockResolvedValueOnce({
      stream,
      contentType: 'video/mp4',
      totalSize: 100,
      range: { start: 0, end: 9 },
    });

    const res = new MockResponse();
    await controller.streamVideo(
      'Slug1234567',
      'bytes=0-9',
      res as unknown as Response,
    );

    await new Promise((resolve) => res.once('finish', resolve));

    expect(res.statusCode).toBe(HttpStatus.PARTIAL_CONTENT);
    expect(res.headers['Accept-Ranges']).toBe('bytes');
    expect(res.headers['Content-Range']).toBe('bytes 0-9/100');
    expect(res.headers['Content-Length']).toBe('10');
    expect(res.headers['Content-Type']).toBe('video/mp4');
    expect(Buffer.concat(res.chunks).toString()).toBe('0123456789');
  });

  it('sets 200 OK headers when Range header is omitted', async () => {
    const stream = Readable.from([Buffer.from('full-video')]);
    videosService.openVideoStream.mockResolvedValueOnce({
      stream,
      contentType: 'video/mp4',
      totalSize: 10,
    });

    const res = new MockResponse();
    await controller.streamVideo(
      'Slug1234567',
      undefined,
      res as unknown as Response,
    );

    await new Promise((resolve) => res.once('finish', resolve));

    expect(res.statusCode).toBe(HttpStatus.OK);
    expect(res.headers['Accept-Ranges']).toBe('bytes');
    expect(res.headers['Content-Length']).toBe('10');
    expect(res.headers['Content-Range']).toBeUndefined();
  });

  it('sets Content-Disposition attachment header on downloadVideo', async () => {
    const stream = Readable.from([Buffer.from('binary')]);
    videosService.openVideoDownload.mockResolvedValueOnce({
      stream,
      contentType: 'video/mp4',
      totalSize: 6,
      filename: 'Slug1234567.mp4',
    });

    const res = new MockResponse();
    await controller.downloadVideo('Slug1234567', res as unknown as Response);
    await new Promise((resolve) => res.once('finish', resolve));

    expect(res.statusCode).toBe(HttpStatus.OK);
    expect(res.headers['Content-Disposition']).toBe(
      'attachment; filename="Slug1234567.mp4"',
    );
  });

  it('destroys upstream stream when HTTP response closes early', async () => {
    const stream = new Readable({
      read() {
        // Keep open until destroyed
      },
    });
    const destroySpy = jest.spyOn(stream, 'destroy');
    videosService.openThumbnailStream.mockResolvedValueOnce({
      stream,
      contentLength: 100,
    });

    const res = new MockResponse();
    await controller.getThumbnail('Slug1234567', res as unknown as Response);
    res.emit('close');

    expect(destroySpy).toHaveBeenCalled();
  });
});

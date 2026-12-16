import { InvalidRangeException } from '../../common/exceptions/domain.exception';
import { parseByteRange } from './range-parser.util';

describe('parseByteRange', () => {
  const chunk = 2 * 1024 * 1024; // 2 MiB

  it('parses explicit closed byte ranges', () => {
    expect(parseByteRange('bytes=0-1023', 5000, chunk)).toEqual({
      start: 0,
      end: 1023,
    });
  });

  it('clamps end to totalSize - 1 when requested end exceeds total size', () => {
    expect(parseByteRange('bytes=4000-99999', 5000, chunk)).toEqual({
      start: 4000,
      end: 4999,
    });
  });

  it('caps open-ended ranges to defaultChunkBytes', () => {
    const largeTotal = 50 * 1024 * 1024;
    expect(parseByteRange('bytes=0-', largeTotal, chunk)).toEqual({
      start: 0,
      end: chunk - 1,
    });
  });

  it('parses suffix byte ranges (bytes=-N)', () => {
    expect(parseByteRange('bytes=-500', 5000, chunk)).toEqual({
      start: 4500,
      end: 4999,
    });
  });

  it.each([
    'items=0-10',
    'bytes=-',
    'bytes=0-10, 20-30',
    'bytes=5000-5001',
    'bytes=5000-',
    'bytes=300-200',
    'bytes=-0',
  ])('throws InvalidRangeException for invalid header %s', (header) => {
    expect(() => parseByteRange(header, 5000, chunk)).toThrow(
      InvalidRangeException,
    );
  });
});

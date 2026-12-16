import { ArgumentsHost } from '@nestjs/common';
import { DomainExceptionFilter } from './domain-exception.filter';
import {
  EmailAlreadyExistsException,
  EmailNotConfirmedException,
  InvalidCredentialsException,
  InvalidTokenException,
  TokenExpiredException,
  TokenReuseDetectedException,
  VideoNotFoundException,
  VideoAccessDeniedException,
  VideoInvalidStatusException,
  VideoNotReadyException,
  VideoThumbnailNotFoundException,
  VideoFileTooLargeException,
  VideoUnsupportedMediaTypeException,
  UploadSessionNotFoundException,
  UploadInvalidPartNumberException,
  UploadCompletionFailedException,
  StorageOperationFailedException,
  InvalidRangeException,
} from '../exceptions/domain.exception';

describe('DomainExceptionFilter', () => {
  let filter: DomainExceptionFilter;
  let mockJson: jest.Mock;
  let mockStatus: jest.Mock;
  let mockHost: ArgumentsHost;

  beforeEach(() => {
    filter = new DomainExceptionFilter();
    mockJson = jest.fn();
    mockStatus = jest.fn().mockReturnValue({ json: mockJson });

    mockHost = {
      switchToHttp: () => ({
        getResponse: () => ({ status: mockStatus }),
        getRequest: () => ({ url: '/test', method: 'POST' }),
      }),
      getArgs: () => [],
      getArgByIndex: () => null,
      switchToRpc: () => ({}) as any,
      switchToWs: () => ({}) as any,
      getType: () => 'http',
    } as unknown as ArgumentsHost;
  });

  it('maps EmailAlreadyExistsException to 409 with EMAIL_ALREADY_EXISTS', () => {
    filter.catch(new EmailAlreadyExistsException(), mockHost);

    expect(mockStatus).toHaveBeenCalledWith(409);
    expect(mockJson).toHaveBeenCalledWith({
      statusCode: 409,
      error: 'EMAIL_ALREADY_EXISTS',
      message: 'Email is already registered',
    });
  });

  it('maps InvalidCredentialsException to 401 with INVALID_CREDENTIALS', () => {
    filter.catch(new InvalidCredentialsException(), mockHost);

    expect(mockStatus).toHaveBeenCalledWith(401);
    expect(mockJson).toHaveBeenCalledWith({
      statusCode: 401,
      error: 'INVALID_CREDENTIALS',
      message: expect.any(String),
    });
  });

  it('maps EmailNotConfirmedException to 403 with EMAIL_NOT_CONFIRMED', () => {
    filter.catch(new EmailNotConfirmedException(), mockHost);

    expect(mockStatus).toHaveBeenCalledWith(403);
    expect(mockJson).toHaveBeenCalledWith({
      statusCode: 403,
      error: 'EMAIL_NOT_CONFIRMED',
      message: expect.any(String),
    });
  });

  it('maps InvalidTokenException to 401 with INVALID_TOKEN', () => {
    filter.catch(new InvalidTokenException(), mockHost);

    expect(mockStatus).toHaveBeenCalledWith(401);
    expect(mockJson).toHaveBeenCalledWith({
      statusCode: 401,
      error: 'INVALID_TOKEN',
      message: expect.any(String),
    });
  });

  it('maps TokenExpiredException to 401 with TOKEN_EXPIRED', () => {
    filter.catch(new TokenExpiredException(), mockHost);

    expect(mockStatus).toHaveBeenCalledWith(401);
    expect(mockJson).toHaveBeenCalledWith({
      statusCode: 401,
      error: 'TOKEN_EXPIRED',
      message: expect.any(String),
    });
  });

  it('maps TokenReuseDetectedException to 401 with TOKEN_REUSE_DETECTED', () => {
    filter.catch(new TokenReuseDetectedException(), mockHost);

    expect(mockStatus).toHaveBeenCalledWith(401);
    expect(mockJson).toHaveBeenCalledWith({
      statusCode: 401,
      error: 'TOKEN_REUSE_DETECTED',
      message: expect.any(String),
    });
  });

  it.each([
    [new VideoNotFoundException(), 404, 'VIDEO_NOT_FOUND'],
    [new VideoAccessDeniedException(), 403, 'VIDEO_ACCESS_DENIED'],
    [new VideoInvalidStatusException(), 409, 'VIDEO_INVALID_STATUS'],
    [new VideoNotReadyException(), 409, 'VIDEO_NOT_READY'],
    [new VideoThumbnailNotFoundException(), 404, 'VIDEO_THUMBNAIL_NOT_FOUND'],
    [new VideoFileTooLargeException(), 400, 'VIDEO_FILE_TOO_LARGE'],
    [
      new VideoUnsupportedMediaTypeException('text/plain'),
      415,
      'VIDEO_UNSUPPORTED_MEDIA_TYPE',
    ],
    [new UploadSessionNotFoundException(), 404, 'UPLOAD_SESSION_NOT_FOUND'],
    [
      new UploadInvalidPartNumberException(),
      400,
      'UPLOAD_INVALID_PART_NUMBER',
    ],
    [new UploadCompletionFailedException(), 400, 'UPLOAD_COMPLETION_FAILED'],
    [new StorageOperationFailedException(), 502, 'STORAGE_OPERATION_FAILED'],
    [new InvalidRangeException(), 416, 'INVALID_RANGE'],
  ])(
    'maps %p to HTTP %i with code %s',
    (exception, expectedStatus, expectedCode) => {
      filter.catch(exception, mockHost);

      expect(mockStatus).toHaveBeenCalledWith(expectedStatus);
      expect(mockJson).toHaveBeenCalledWith({
        statusCode: expectedStatus,
        error: expectedCode,
        message: expect.any(String),
      });
    },
  );
});

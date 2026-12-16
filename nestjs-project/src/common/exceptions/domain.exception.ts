export abstract class DomainException extends Error {
  constructor(
    public readonly errorCode: string,
    public readonly httpStatus: number,
    message: string,
  ) {
    super(message);
    this.name = this.constructor.name;
  }
}

export class EmailAlreadyExistsException extends DomainException {
  constructor() {
    super('EMAIL_ALREADY_EXISTS', 409, 'Email is already registered');
  }
}

export class InvalidCredentialsException extends DomainException {
  constructor() {
    super('INVALID_CREDENTIALS', 401, 'Invalid email or password');
  }
}

export class EmailNotConfirmedException extends DomainException {
  constructor() {
    super('EMAIL_NOT_CONFIRMED', 403, 'Email address has not been confirmed');
  }
}

export class InvalidTokenException extends DomainException {
  constructor() {
    super('INVALID_TOKEN', 401, 'Token is invalid');
  }
}

export class TokenExpiredException extends DomainException {
  constructor() {
    super('TOKEN_EXPIRED', 401, 'Token has expired');
  }
}

export class TokenReuseDetectedException extends DomainException {
  constructor() {
    super(
      'TOKEN_REUSE_DETECTED',
      401,
      'Token reuse detected — all sessions revoked',
    );
  }
}

export class VideoNotFoundException extends DomainException {
  constructor() {
    super('VIDEO_NOT_FOUND', 404, 'Video not found');
  }
}

export class VideoAccessDeniedException extends DomainException {
  constructor() {
    super(
      'VIDEO_ACCESS_DENIED',
      403,
      'You do not have permission to access this video',
    );
  }
}

export class VideoInvalidStatusException extends DomainException {
  constructor(message = 'Video operation is invalid for current status') {
    super('VIDEO_INVALID_STATUS', 409, message);
  }
}

export class VideoNotReadyException extends DomainException {
  constructor() {
    super('VIDEO_NOT_READY', 409, 'Video is not ready for playback');
  }
}

export class VideoThumbnailNotFoundException extends DomainException {
  constructor() {
    super('VIDEO_THUMBNAIL_NOT_FOUND', 404, 'Video thumbnail not found');
  }
}

export class VideoFileTooLargeException extends DomainException {
  constructor() {
    super(
      'VIDEO_FILE_TOO_LARGE',
      400,
      'Video file size exceeds the maximum limit of 10GB',
    );
  }
}

export class VideoUnsupportedMediaTypeException extends DomainException {
  constructor(mimeType?: string) {
    super(
      'VIDEO_UNSUPPORTED_MEDIA_TYPE',
      415,
      mimeType
        ? `Unsupported video media type: ${mimeType}`
        : 'Unsupported video media type',
    );
  }
}

export class UploadSessionNotFoundException extends DomainException {
  constructor() {
    super('UPLOAD_SESSION_NOT_FOUND', 404, 'Upload session not found');
  }
}

export class UploadInvalidPartNumberException extends DomainException {
  constructor() {
    super(
      'UPLOAD_INVALID_PART_NUMBER',
      400,
      'Invalid multipart upload part number',
    );
  }
}

export class UploadCompletionFailedException extends DomainException {
  constructor(message = 'Failed to complete multipart upload') {
    super('UPLOAD_COMPLETION_FAILED', 400, message);
  }
}

export class StorageOperationFailedException extends DomainException {
  constructor(message = 'Object storage operation failed') {
    super('STORAGE_OPERATION_FAILED', 502, message);
  }
}

export class InvalidRangeException extends DomainException {
  constructor(public readonly totalSize?: number) {
    super('INVALID_RANGE', 416, 'Requested byte range is not satisfiable');
  }
}

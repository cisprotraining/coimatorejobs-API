// Base error class
export class CustomError extends Error {
  // constructor operation.
  constructor(message, statusCode) {
    super(message);
    this.statusCode = statusCode;
    this.name = this.constructor.name;
    Error.captureStackTrace(this, this.constructor);
  }
}

// Specific error types
export class BadRequestError extends CustomError {
  // constructor operation.
  constructor(message = 'Bad Request') {
    super(message, 400);
  }
}

export class UnauthorizedError extends CustomError {
  // constructor operation.
  constructor(message = 'Unauthorized') {
    super(message, 401);
  }
}

export class ForbiddenError extends CustomError {
  // constructor operation.
  constructor(message = 'Forbidden') {
    super(message, 403);
  }
}

export class NotFoundError extends CustomError {
  // constructor operation.
  constructor(message = 'Resource Not Found') {
    super(message, 404);
  }
}

export class ConflictError extends CustomError {
  // constructor operation.
  constructor(message = 'Conflict') {
    super(message, 409);
  }
}
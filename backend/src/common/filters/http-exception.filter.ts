import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpException,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import { Request, Response } from 'express';

@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  private readonly logger = new Logger(AllExceptionsFilter.name);

  catch(exception: unknown, host: ArgumentsHost): void {
    const ctx = host.switchToHttp();
    const response = ctx.getResponse<Response>();
    const request = ctx.getRequest<Request>();

    let status = HttpStatus.INTERNAL_SERVER_ERROR;
    let message: string | string[] = 'Internal server error';
    let error = 'InternalServerError';
    let code: string | undefined;
    let details: unknown;

    if (exception instanceof HttpException) {
      status = exception.getStatus();
      const body = exception.getResponse();
      if (typeof body === 'string') {
        message = body;
      } else if (typeof body === 'object' && body !== null) {
        const obj = body as Record<string, unknown>;
        message = (obj['message'] as string | string[]) ?? exception.message;
        error = (obj['error'] as string) ?? exception.name;
        if (typeof obj['code'] === 'string') code = obj['code'];
        if (obj['details'] !== undefined) details = obj['details'];
      }
    } else {
      const safePath = (request.url || '').split('?')[0];
      this.logger.error(
        `Unhandled exception on ${request.method} ${safePath}`,
        exception instanceof Error ? exception.stack : String(exception),
      );
    }

    response.status(status).json({
      statusCode: status,
      error,
      message,
      ...(code ? { code } : {}),
      ...(details !== undefined ? { details } : {}),
      path: (request.url || '').split('?')[0],
      timestamp: new Date().toISOString(),
    });
  }
}

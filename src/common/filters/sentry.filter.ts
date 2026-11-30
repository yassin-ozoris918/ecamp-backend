import {
  ExceptionFilter,
  Catch,
  ArgumentsHost,
  HttpException,
  HttpStatus,
} from '@nestjs/common';
import * as Sentry from '@sentry/node';
import { Request, Response } from 'express';
import { Prisma } from '@prisma/client';

@Catch()
export class SentryFilter implements ExceptionFilter {
  catch(exception: any, host: ArgumentsHost) {
    const ctx = host.switchToHttp();
    const response = ctx.getResponse<Response>();
    const request = ctx.getRequest<Request>();

    const status =
      exception instanceof HttpException
        ? exception.getStatus()
        : HttpStatus.INTERNAL_SERVER_ERROR;

    // Attach Context
    Sentry.withScope((scope) => {
      scope.setExtra('route', request.url);
      scope.setExtra('method', request.method);
      scope.setExtra('body', request.body);
      
      const user = (request as any).user;
      if (user) {
        scope.setUser({
          id: user.sub || user.id,
          role: user.role,
        });
      }

      // Check specific failures requested by user
      if (
        exception instanceof Prisma.PrismaClientKnownRequestError ||
        exception instanceof Prisma.PrismaClientInitializationError ||
        exception instanceof Prisma.PrismaClientUnknownRequestError ||
        exception instanceof Prisma.PrismaClientRustPanicError ||
        exception instanceof Prisma.PrismaClientValidationError
      ) {
        scope.setTag('type', 'database_failure');
      } else if (status === 401) {
        scope.setTag('type', 'authentication_failure');
      } else if (status === 403) {
        scope.setTag('type', 'authorization_failure');
      } else if (exception.message?.toLowerCase().includes('ai') || exception.message?.toLowerCase().includes('gemini')) {
        scope.setTag('type', 'ai_service_failure');
      } else if (exception.message?.toLowerCase().includes('s3') || exception.message?.toLowerCase().includes('storage')) {
        scope.setTag('type', 'storage_failure');
      } else if (status >= 500) {
        scope.setTag('type', 'unhandled_exception');
      }

      // Capture the exception in Sentry
      Sentry.captureException(exception);
    });

    // Determine standard response message and extra fields
    // Unexpected errors (database, code bugs) are logged to Sentry above; their text can contain table
    // and column names, so users only get a generic message.
    let message: any = exception instanceof HttpException ? exception.message : 'Internal server error';
    let extraFields: Record<string, any> = {};

    if (exception instanceof HttpException) {
      const resp = exception.getResponse();
      if (typeof resp === 'string') {
        message = resp;
      } else if (typeof resp === 'object' && resp !== null) {
        const { message: m, ...rest } = resp as any;
        if (m) {
          message = m;
        }
        extraFields = rest;
      }
    }

    response.status(status).json({
      statusCode: status,
      timestamp: new Date().toISOString(),
      path: request.url,
      message,
      ...extraFields,
    });
  }
}

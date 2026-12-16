import { ArgumentsHost, Catch, ExceptionFilter, HttpException, HttpStatus, Logger } from '@nestjs/common';

@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  private readonly log = new Logger('HTTP');

  catch(exception: any, host: ArgumentsHost) {
    const res = host.switchToHttp().getResponse();
    const req = host.switchToHttp().getRequest();
    let status = HttpStatus.INTERNAL_SERVER_ERROR;
    let message: string | string[] = 'Internal server error';
    let code = 'INTERNAL';
    let details: { errors?: unknown[]; imported?: number } = {};

    if (exception instanceof HttpException) {
      status = exception.getStatus();
      const r: any = exception.getResponse();
      message = typeof r === 'string' ? r : r.message || exception.message;
      code = (typeof r === 'object' && r.code) || HttpStatus[status] || 'ERROR';
      if (typeof r === 'object' && Array.isArray(r.errors)) details = { errors: r.errors, ...(r.imported === 0 ? { imported: 0 } : {}) };
    } else if (exception?.code === 11000) {
      status = HttpStatus.CONFLICT;
      const fields = Object.keys(exception.keyPattern || {}).filter((k) => k !== 'enterpriseId');
      message = `Already exists${fields.length ? `: ${fields.join(', ')}` : ''}`;
      code = 'DUPLICATE';
    } else if (exception?.name === 'ValidationError') {
      status = HttpStatus.BAD_REQUEST;
      message = Object.values(exception.errors || {}).map((e: any) => e.message);
      code = 'VALIDATION';
    } else if (exception?.name === 'CastError') {
      status = HttpStatus.BAD_REQUEST;
      message = `Invalid ${exception.path}`;
      code = 'VALIDATION';
    } else {
      this.log.error(`${req.method} ${req.url} -> ${exception?.stack || exception}`);
    }

    res.status(status).json({ statusCode: status, code, message, ...details, path: req.url, timestamp: new Date().toISOString() });
  }
}

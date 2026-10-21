import { BadRequestException, Controller, Delete, Get, Post, Query, Res, UploadedFile, UseInterceptors } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { lookup } from 'mime-types';
import { Eid } from '../common/decorators';
import { FilesService } from './files.service';

@ApiTags('files')
@Controller('files')
export class FilesController {
  constructor(private readonly files: FilesService) {}

  /** multipart/form-data  field "file"; purpose is a free label such as "comments", "invoices", "content". */
  @Post()
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: 25 * 1024 * 1024 } }))
  upload(@Eid() eid: string, @UploadedFile() file: any, @Query('purpose') purpose = 'general') {
    if (!file) throw new BadRequestException('Attach a file in the "file" field');
    return this.files.save(eid, purpose, file);
  }

  /** `?key=` instead of a path param because keys contain slashes. The web app passes ?access_token= for <img>/<a> usage. */
  @Get()
  async download(@Eid() eid: string, @Query('key') key: string, @Res() res: Response) {
    if (!key) throw new BadRequestException('key is required');
    const f = await this.files.open(eid, key);
    if (f.url) return res.redirect(f.url);
    res.setHeader('Content-Type', (lookup(f.name) as string) || 'application/octet-stream');
    res.setHeader('Content-Disposition', `inline; filename="${f.name}"`);
    res.setHeader('Cache-Control', 'private, max-age=300');
    f.stream!.pipe(res);
  }

  @Delete()
  async remove(@Eid() eid: string, @Query('key') key: string) {
    await this.files.remove(eid, key);
    return { ok: true };
  }
}

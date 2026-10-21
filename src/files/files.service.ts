import { BadRequestException, ForbiddenException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { DeleteObjectCommand, GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { randomUUID } from 'crypto';
import { createReadStream, promises as fs } from 'fs';
import { dirname, join, normalize } from 'path';
import { Env, ENV } from '../config/env';

export interface StoredFile {
  key: string;
  name: string;
  size: number;
  contentType: string;
}

const MAX_BYTES = 25 * 1024 * 1024;
const BLOCKED = /\.(exe|bat|cmd|com|msi|scr|js|mjs|sh|ps1|jar|dll|vbs)$/i;

/**
 * Tenant-scoped blob storage. Keys always start with the enterprise id, and every read/delete re-checks that
 * prefix, so one enterprise can never address another's files even with a guessed key.
 * Drivers: "local" (disk, for development / single box) and "s3" (any S3-compatible service).
 */
@Injectable()
export class FilesService {
  private s3?: S3Client;

  constructor(@Inject(ENV) private readonly env: Env) {
    if (env.storage.driver === 's3') {
      this.s3 = new S3Client({ region: env.storage.region, endpoint: env.storage.endpoint || undefined, forcePathStyle: !!env.storage.endpoint });
    }
  }

  private safeName(name: string) {
    return name.replace(/[^\w.\- ()]+/g, '_').slice(0, 120) || 'file';
  }

  async save(eid: string, purpose: string, file: { originalname: string; buffer: Buffer; mimetype: string; size: number }): Promise<StoredFile> {
    if (!file?.buffer?.length) throw new BadRequestException('Empty file');
    if (file.size > MAX_BYTES) throw new BadRequestException('Files can be at most 25 MB');
    if (BLOCKED.test(file.originalname)) throw new BadRequestException('This file type is not allowed');
    const name = this.safeName(file.originalname);
    const key = `${eid}/${purpose.replace(/[^\w-]/g, '')}/${randomUUID()}/${name}`;
    if (this.s3) {
      await this.s3.send(new PutObjectCommand({ Bucket: this.env.storage.bucket, Key: key, Body: file.buffer, ContentType: file.mimetype }));
    } else {
      const path = this.localPath(key);
      await fs.mkdir(dirname(path), { recursive: true });
      await fs.writeFile(path, file.buffer);
    }
    return { key, name, size: file.size, contentType: file.mimetype };
  }

  private localPath(key: string) {
    const p = normalize(join(this.env.storage.localDir, key));
    if (!p.startsWith(normalize(this.env.storage.localDir))) throw new ForbiddenException();
    return p;
  }

  private assertOwn(eid: string, key: string) {
    if (!key.startsWith(`${eid}/`) || key.includes('..')) throw new ForbiddenException('That file belongs to another enterprise');
  }

  /** Returns either a redirect URL (S3) or a readable stream (local). */
  async open(eid: string, key: string): Promise<{ url?: string; stream?: NodeJS.ReadableStream; name: string; contentType?: string }> {
    this.assertOwn(eid, key);
    const name = key.split('/').pop()!;
    if (this.s3) {
      const url = await getSignedUrl(this.s3, new GetObjectCommand({ Bucket: this.env.storage.bucket, Key: key, ResponseContentDisposition: `inline; filename="${name}"` }), { expiresIn: 300 });
      return { url, name };
    }
    const path = this.localPath(key);
    try {
      await fs.access(path);
    } catch {
      throw new NotFoundException('File not found');
    }
    return { stream: createReadStream(path), name };
  }

  async remove(eid: string, key: string) {
    this.assertOwn(eid, key);
    if (this.s3) await this.s3.send(new DeleteObjectCommand({ Bucket: this.env.storage.bucket, Key: key }));
    else await fs.rm(this.localPath(key), { force: true });
  }
}

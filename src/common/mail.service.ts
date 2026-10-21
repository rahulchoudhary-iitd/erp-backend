import { Inject, Injectable, Logger } from '@nestjs/common';
import * as nodemailer from 'nodemailer';
import { Env, ENV } from '../config/env';

@Injectable()
export class MailService {
  private readonly log = new Logger('Mail');
  private transport: nodemailer.Transporter | null = null;

  constructor(@Inject(ENV) private readonly env: Env) {
    if (env.smtp.host) {
      this.transport = nodemailer.createTransport({
        host: env.smtp.host,
        port: env.smtp.port,
        secure: env.smtp.port === 465,
        auth: env.smtp.user ? { user: env.smtp.user, pass: env.smtp.pass } : undefined,
      });
    }
  }

  /** Never throws: mail failures must not break the business transaction that triggered them. */
  async send(to: string | string[], subject: string, html: string, text?: string): Promise<boolean> {
    if (!this.transport) {
      this.log.log(`[mail disabled] to=${[].concat(to as any).join(',')} subject="${subject}"\n${text ?? html.replace(/<[^>]+>/g, ' ')}`);
      return false;
    }
    try {
      await this.transport.sendMail({ from: this.env.smtp.from, to, subject, html, text });
      return true;
    } catch (e: any) {
      this.log.warn(`send failed: ${e.message}`);
      return false;
    }
  }

  layout(title: string, bodyHtml: string, cta?: { label: string; url: string }) {
    return `<div style="font-family:Inter,Arial,sans-serif;max-width:520px;margin:auto;padding:24px;color:#0f172a">
<h2 style="margin:0 0 12px">${title}</h2><div style="font-size:14px;line-height:1.6">${bodyHtml}</div>
${cta ? `<p style="margin:24px 0"><a href="${cta.url}" style="background:#4f46e5;color:#fff;padding:10px 18px;border-radius:8px;text-decoration:none">${cta.label}</a></p><p style="font-size:12px;color:#64748b">${cta.url}</p>` : ''}</div>`;
  }
}

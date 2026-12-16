import { BadRequestException } from '@nestjs/common';
import ExcelJS from 'exceljs';
import { toZoned, zonedToInstant } from '../common/utils/dates';

export interface LogInput {
  workerId?: string; workerCode?: string; workerName?: string; row?: number;
  projectId?: string | null; deliverableId?: string | null; productionOrderId?: string | null;
  startTime: string; endTime?: string; unitsCompleted?: number; pieceRate?: number; note?: string;
}
export interface LogError {
  row?: number; workerCode?: string; field: string; code: string; message: string;
  conflictingRow?: number; conflictingLogId?: string;
}
export const LOG_HEADERS = ['Worker Code', 'Work Date', 'Start Time', 'End Time'];
export function rejectLogs(errors: LogError[]): never {
  throw new BadRequestException({ code: 'LABOUR_VALIDATION', message: 'No logs were saved. Correct the listed errors and try again.', imported: 0, errors });
}
export function timeErrors(start: Date, end: Date | null, tz: string, piece: boolean): LogError[] {
  const errors: LogError[] = [];
  if (!Number.isFinite(start.getTime()) || (end && !Number.isFinite(end.getTime()))) return [{ field: 'time', code: 'INVALID_TIME', message: 'Enter a valid start and end date/time.' }];
  if (!end && !piece) errors.push({ field: 'endTime', code: 'END_REQUIRED', message: 'End date and time are required for time-based work.' });
  if (end) {
    if (toZoned(start, tz).date !== toZoned(end, tz).date) errors.push({ field: 'endTime', code: 'SAME_DAY_REQUIRED', message: `Start and end must be on the same date in ${tz}.` });
    if (end <= start) errors.push({ field: 'endTime', code: 'END_BEFORE_START', message: 'End time must be after start time.' });
  }
  return errors;
}
/** A piece-only entry without an end is a point; it cannot duplicate or sit inside another work interval. */
export function overlaps(a: { startTime: Date; endTime?: Date | null }, b: { startTime: Date; endTime?: Date | null }) {
  if (!a.endTime && !b.endTime) return +a.startTime === +b.startTime;
  if (!a.endTime) return a.startTime >= b.startTime && a.startTime < b.endTime!;
  if (!b.endTime) return b.startTime >= a.startTime && b.startTime < a.endTime;
  return a.startTime < b.endTime && b.startTime < a.endTime;
}

export async function readLogWorkbook(buffer: Buffer, tz: string): Promise<{ rows: LogInput[]; errors: LogError[] }> {
  const wb = new ExcelJS.Workbook();
  try { await wb.xlsx.load(buffer as any); } catch { rejectLogs([{ field: 'file', code: 'INVALID_FILE', message: 'Upload a valid .xlsx workbook.' }]); }
  const sheet = wb.getWorksheet('Work Logs');
  if (!sheet) rejectLogs([{ field: 'file', code: 'MISSING_SHEET', message: 'The workbook must contain a Work Logs sheet. Download the template.' }]);
  if (sheet.rowCount > 501) rejectLogs([{ field: 'file', code: 'ROW_LIMIT', message: 'Upload at most 500 work log rows per file.' }]);
  const errors: LogError[] = [];
  const rows: LogInput[] = [];
  const headers = sheet.getRow(1);
  if (headers.cellCount !== LOG_HEADERS.length || LOG_HEADERS.some((h, i) => headers.getCell(i + 1).text.trim() !== h)) rejectLogs([{ row: 1, field: 'headers', code: 'INVALID_HEADERS', message: 'Use the new four-column template: Worker Code, Work Date, Start Time, End Time. Choose project and deliverable on screen.' }]);
  sheet.eachRow((row, index) => {
    if (index === 1 || !row.hasValues) return;
    const values = LOG_HEADERS.map((_, i) => row.getCell(i + 1).value);
    const workerCode = row.getCell(1).text.trim();
    const error = (field: string, code: string, message: string) => errors.push({ row: index, workerCode, field, code, message });
    row.eachCell((cell, column) => { if (column > LOG_HEADERS.length && cell.text.trim()) error('columns', 'EXTRA_COLUMN', 'Only the four template columns are accepted. Choose project and deliverable on screen.'); });
    if (values.every((v) => v == null || v === '')) return;
    const scalar = (i: number) => {
      const v = values[i];
      if (v == null) return '';
      if (typeof v === 'string' || typeof v === 'number') return String(v).trim();
      error(LOG_HEADERS[i], 'INVALID_CELL', `${LOG_HEADERS[i]} must be plain text or a number, not a formula.`);
      return '';
    };
    const date = (i: number) => {
      const v = values[i];
      const s = v instanceof Date ? v.toISOString().slice(0, 10) : scalar(i);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || !Number.isFinite(Date.parse(`${s}T00:00:00Z`)) || new Date(`${s}T00:00:00Z`).toISOString().slice(0, 10) !== s) {
        error(LOG_HEADERS[i], 'INVALID_DATE', `${LOG_HEADERS[i]} must be a real date in YYYY-MM-DD format.`); return '';
      }
      return s;
    };
    const time = (i: number) => {
      const v = values[i];
      let s: string;
      if (v instanceof Date) s = v.toISOString().slice(11, 16);
      else if (typeof v === 'number' && v >= 0 && v < 1) { const n = Math.round(v * 1440); s = `${String(Math.floor(n / 60)).padStart(2, '0')}:${String(n % 60).padStart(2, '0')}`; }
      else s = scalar(i);
      if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(s)) { error(LOG_HEADERS[i], 'INVALID_TIME', `${LOG_HEADERS[i]} must use 24-hour HH:mm format.`); return ''; }
      return s;
    };
    const workDate = date(1), startTime = time(2), endTime = time(3);
    const instant = (time: string, field: string) => {
      if (!workDate || !time) return '';
      const value = zonedToInstant(`${workDate} ${time}`, tz);
      const local = toZoned(value, tz);
      if (local.date !== workDate || local.minutes !== Number(time.slice(0, 2)) * 60 + Number(time.slice(3))) {
        error(field, 'INVALID_TIME', `${field} does not exist on this date in the company timezone.`);
        return '';
      }
      return value.toISOString();
    };
    rows.push({ row: index, workerCode: scalar(0), startTime: instant(startTime, 'Start Time'), endTime: instant(endTime, 'End Time') || undefined });
  });
  if (!rows.length) errors.push({ field: 'file', code: 'EMPTY_FILE', message: 'Add at least one entry to the Work Logs sheet. Examples are not imported.' });
  return { rows, errors };
}

export function workbookSheet(wb: ExcelJS.Workbook, name: string, headers: string[], rows: unknown[][]) {
  const ws = wb.addWorksheet(name);
  ws.addRow(headers).font = { bold: true };
  rows.forEach((r) => ws.addRow(r));
  ws.columns.forEach((c) => { c.width = 24; });
  ws.views = [{ state: 'frozen', ySplit: 1 }];
  return ws;
}
export async function excelFile(wb: ExcelJS.Workbook, filename: string) {
  return { filename, contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', buffer: Buffer.from(await wb.xlsx.writeBuffer()) };
}

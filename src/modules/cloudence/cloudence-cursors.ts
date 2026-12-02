import { BadRequestException } from '@nestjs/common';

export function encodeTrashCursor(uid: string, date: string, id: string) {
  return Buffer.from(JSON.stringify({ v: 1, uid, date, id })).toString('base64url');
}
export function decodeTrashCursor(cursor: string | undefined, uid: string) {
  if (!cursor) return undefined;
  try {
    if (cursor.length > 1024 || !/^[A-Za-z0-9_-]+$/.test(cursor)) throw Error();
    const value = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (value.v !== 1 || value.uid !== uid || typeof value.date !== 'string' || !Number.isFinite(Date.parse(value.date)) ||
      typeof value.id !== 'string' || !/^[A-Za-z0-9_-]{1,160}$/.test(value.id)) throw Error();
    return { date: value.date as string, id: value.id as string };
  } catch { throw new BadRequestException('Invalid deleted-files cursor. Reload the list.'); }
}

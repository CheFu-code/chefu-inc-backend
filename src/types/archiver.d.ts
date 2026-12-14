// Archiver 8's ESM API currently ships without TypeScript declarations.
declare module 'archiver' {
  import { Transform, Readable } from 'node:stream';
  export class ZipArchive extends Transform {
    constructor(options?: { zlib?: { level: number }; forceZip64?: boolean; highWaterMark?: number });
    append(source: Readable | Buffer | string, data: { name: string; store?: boolean; type?: 'directory' | 'file' }): this;
    finalize(): Promise<void>;
    abort(): this;
  }
}

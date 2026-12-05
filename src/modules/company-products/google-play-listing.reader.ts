export const PLAY_PACKAGES = [
  'co.za.chefu.infinity',
  'co.za.chefu.liftwise',
  'co.za.chefu.muzalo',
  'co.za.chefu.sudoku',
] as const;

export type PlayListing = {
  packageName: string;
  title: string;
  shortDescription: string;
  language: string;
  updatedAt: string;
};

export type PublisherTransport = (
  url: string, method: 'GET' | 'POST' | 'DELETE',
) => Promise<unknown>;

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null ? value as Record<string, unknown> : null;
}

function text(value: unknown, max: number): value is string {
  return typeof value === 'string' && !!value.trim() && value.length <= max;
}

export function validListing(value: unknown, packageName: string): value is PlayListing {
  const item = record(value);
  return !!item && item.packageName === packageName && text(item.title, 160)
    && text(item.shortDescription, 500) && text(item.language, 35)
    && typeof item.updatedAt === 'string' && Number.isFinite(Date.parse(item.updatedAt))
    && Date.parse(item.updatedAt) <= Date.now() + 60_000;
}

export function selectListing(value: unknown, language: string) {
  const listings = record(value)?.listings;
  if (!Array.isArray(listings)) throw new Error('Invalid Google Play listing response.');
  const valid = listings.map(record).filter(item => item && text(item.title, 160)
    && text(item.shortDescription, 500) && text(item.language, 35));
  const selected = [language, 'en-GB', 'en-US', 'en'].map(code =>
    valid.find(item => item?.language === code)).find(Boolean)
    ?? valid.find(item => String(item?.language).startsWith('en-'));
  if (!selected) throw new Error('No supported Google Play listing.');
  return {
    title: String(selected.title).trim(),
    shortDescription: String(selected.shortDescription).trim(),
    language: String(selected.language),
  };
}

/** Read a published-state snapshot; never update or commit an edit. */
export class GooglePlayListingReader {
  private tail: Promise<void> = Promise.resolve();
  constructor(
    private readonly request: PublisherTransport,
    private readonly language = 'en-ZA',
    private readonly cleanupFailed: () => void = () => {},
  ) {}

  read(packageName: string): Promise<PlayListing> {
    // Keep snapshots for this identity sequential; never share an open edit.
    const result = this.tail.then(() => this.readSnapshot(packageName));
    this.tail = result.then(() => {}, () => {});
    return result;
  }

  private async readSnapshot(packageName: string): Promise<PlayListing> {
    if (!(PLAY_PACKAGES as readonly string[]).includes(packageName)) {
      throw new Error('Unsupported app package.');
    }
    const base = `https://androidpublisher.googleapis.com/androidpublisher/v3/applications/${encodeURIComponent(packageName)}/edits`;
    const snapshot = record(await this.request(base, 'POST'));
    if (!text(snapshot?.id, 200)) throw new Error('Invalid Google Play edit response.');
    const editUrl = `${base}/${encodeURIComponent(snapshot.id)}`;
    try {
      const result = await this.request(`${editUrl}/listings`, 'GET');
      return { packageName, ...selectListing(result, this.language), updatedAt: new Date().toISOString() };
    } finally {
      try { await this.request(editUrl, 'DELETE'); }
      catch { this.cleanupFailed(); }
    }
  }
}

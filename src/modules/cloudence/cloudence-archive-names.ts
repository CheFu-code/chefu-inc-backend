export function archiveName(value: string) {
  const name = Array.from(value.normalize('NFKC').replace(/[\x00-\x1f\x7f/\\:*?"<>|]/g, '_')).slice(0, 180).join('').replace(/[ .]+$/g, '');
  if (!name || name === '.' || name === '..') return 'file';
  return /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name) ? `_${name}` : name;
}

export function uniqueArchiveName(value: string, used: Set<string>) {
  const safe = archiveName(value);
  const dot = safe.lastIndexOf('.');
  const base = dot > 0 ? safe.slice(0, dot) : safe;
  const extension = dot > 0 ? safe.slice(dot) : '';
  let name = safe, suffix = 2;
  while (used.has(name.toLowerCase())) name = `${base} (${suffix++})${extension}`;
  used.add(name.toLowerCase());
  return name;
}

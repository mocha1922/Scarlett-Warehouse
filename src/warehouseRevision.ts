let revisionChannel = '';
export function setRevisionChannel(channel: string | null) {
  revisionChannel = channel && /^[a-f0-9]{64}$/.test(channel) ? channel : '';
}
export function hasRevisionChannel() { return Boolean(revisionChannel); }

export async function checkWarehouseRevision(current: number): Promise<boolean> {
  if (!revisionChannel) return true;
  try {
    const response = await fetch('/api/warehouse/revision/' + revisionChannel, { credentials: 'omit', signal: AbortSignal.timeout(8000) });
    if (response.ok) {
      const { revision } = await response.json();
      if (Number.isSafeInteger(revision)) return revision > current;
    }
  } catch { /* Recover through the normal authenticated sync. */ }
  revisionChannel = '';
  return true;
}


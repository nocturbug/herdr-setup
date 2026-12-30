const AGY_IDS = new Set(['antigravity', 'agy']);
const VALID_WINDOWS = new Set(['5h', 'weekly']);

export function isAgyWorker(worker) {
  if (!worker || typeof worker !== 'object') return false;
  const address = worker.address;
  if (typeof address !== 'string' || address.length === 0 || address.includes('/')) {
    return false;
  }

  const programKey = typeof worker.program?.key === 'string'
    ? worker.program.key.trim().toLowerCase()
    : '';
  const oscApp = typeof worker.app === 'string'
    ? worker.app.trim().toLowerCase()
    : (typeof worker.osc?.app === 'string' ? worker.osc.app.trim().toLowerCase() : '');

  return AGY_IDS.has(programKey) || AGY_IDS.has(oscApp);
}

export function agyCliPath(homeDir, platform = null) {
  const isWindows = platform === 'windows'
    || (typeof homeDir === 'string' && /^[A-Za-z]:[\\/]/.test(homeDir));
  if (isWindows) {
    if (typeof homeDir !== 'string' || homeDir.trim().length === 0) return null;
    return `${homeDir.replace(/[\\/]+$/, '')}/AppData/Local/agy/bin/agy.exe`;
  }
  return 'agy';
}

export function parseAgyQuota(json) {
  let payload = json;
  if (typeof payload === 'string') {
    try {
      payload = JSON.parse(payload);
    } catch {
      return null;
    }
  }

  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return null;
  }
  if (payload.status !== 'SUCCESS' || payload.command?.name !== 'usage') {
    return null;
  }

  const rawGroups = payload.command?.data?.groups;
  if (!Array.isArray(rawGroups)) {
    return null;
  }

  const groups = [];
  for (const rawGroup of rawGroups) {
    if (!rawGroup || typeof rawGroup !== 'object' || Array.isArray(rawGroup)) continue;
    if (!Array.isArray(rawGroup.buckets)) continue;

    const groupName = typeof rawGroup.name === 'string' ? rawGroup.name.trim() : '';
    const buckets = [];
    for (const rawBucket of rawGroup.buckets) {
      if (!rawBucket || typeof rawBucket !== 'object' || Array.isArray(rawBucket)) continue;

      const win = typeof rawBucket.window === 'string' ? rawBucket.window.trim().toLowerCase() : '';
      if (!VALID_WINDOWS.has(win)) continue;

      const fraction = rawBucket.remaining_fraction;
      if (typeof fraction !== 'number' || !Number.isFinite(fraction) || fraction < 0 || fraction > 1) {
        continue;
      }

      const id = typeof rawBucket.id === 'string' ? rawBucket.id : '';
      const resetTime = typeof rawBucket.reset_time === 'string' && rawBucket.reset_time.trim()
        ? rawBucket.reset_time.trim()
        : null;
      const remainingPercent = Math.round(fraction * 100);

      buckets.push({
        id,
        window: win,
        label: win === '5h' ? '5h' : 'Weekly',
        remaining_fraction: fraction,
        remainingPercent,
        reset_time: resetTime,
      });
    }

    if (buckets.length > 0) {
      groups.push({ name: groupName, buckets });
    }
  }

  return groups.length > 0 ? { groups } : null;
}

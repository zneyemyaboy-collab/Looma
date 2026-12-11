import { http } from '@kit.NetworkKit';
import { ConnectionProfile } from './ConnectionStore';

interface HealthBody {
  ok: boolean;
  service: string;
  lineId?: string;
  authRequired?: boolean;
}

export interface LineHealth {
  profile: ConnectionProfile;
  latencyMs: number;
  lineId: string;
  authRequired: boolean;
}

const TEMP_HOST = /\.(trycloudflare\.com|(?:(?:run|a\.free|free)\.)?pinggy(?:-free)?\.(?:link|net|io)|lhr\.life|localhost\.run)(?::\d+)?$/i;

export function lineKind(profile: ConnectionProfile): string {
  if (profile.kind === 'lan') {
    return '局域网';
  }
  if (TEMP_HOST.test(profile.origin)) {
    return '临时公网';
  }
  return profile.origin.startsWith('https://') ? '固定公网' : '自定义';
}

function priority(profile: ConnectionProfile): number {
  if (profile.kind === 'lan') {
    return 0;
  }
  return TEMP_HOST.test(profile.origin) ? 2 : 1;
}

export async function probeLine(profile: ConnectionProfile): Promise<LineHealth | null> {
  const request = http.createHttp();
  const startedAt = Date.now();
  try {
    const result = await request.request(profile.origin + '/health?lite=1', {
      method: http.RequestMethod.GET,
      expectDataType: http.HttpDataType.STRING,
      usingCache: false,
      connectTimeout: 2500,
      readTimeout: 2500,
      header: { 'X-Pinggy-No-Screen': '1' }
    });
    if (result.responseCode !== 200 || typeof result.result !== 'string') {
      return null;
    }
    const health = JSON.parse(result.result) as HealthBody;
    if (!health.ok || health.service !== 'agent-control') {
      return null;
    }
    return {
      profile: profile,
      latencyMs: Date.now() - startedAt,
      lineId: health.lineId || '',
      authRequired: health.authRequired === true
    };
  } catch {
    return null;
  } finally {
    request.destroy();
  }
}

export async function findHealthyAlternate(
  profiles: ConnectionProfile[], current: ConnectionProfile, lineId: string
): Promise<LineHealth | null> {
  const candidates = profiles.filter((profile: ConnectionProfile) => profile.id !== current.id);
  const checks = await Promise.all(candidates.map((profile: ConnectionProfile) => probeLine(profile)));
  let best: LineHealth | null = null;
  for (const result of checks) {
    if (result === null || result.lineId !== lineId ||
      (result.authRequired && result.profile.pairUrl.indexOf('/connect/') < 0)) {
      continue;
    }
    if (best === null || priority(result.profile) < priority(best.profile) ||
      (priority(result.profile) === priority(best.profile) && result.latencyMs < best.latencyMs)) {
      best = result;
    }
  }
  return best;
}

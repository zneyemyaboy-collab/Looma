import { preferences } from '@kit.ArkData';
import { common } from '@kit.AbilityKit';

export type ConnectionKind = 'lan' | 'tunnel' | 'custom';

export interface ConnectionProfile {
  id: string;
  label: string;
  kind: ConnectionKind;
  origin: string;
  pairUrl: string;
  lastUsedAt: number;
}

export interface ParsedEndpoint {
  valid: boolean;
  origin: string;
  pairUrl: string;
  host: string;
  kind: ConnectionKind;
  label: string;
}

const PREF_FILE_NAME = 'agent_remote_store';
const KEY_PROFILES = 'saved_profiles_v1';
const KEY_ACTIVE_ID = 'active_profile_id_v1';
const MAX_PROFILES = 8;

export function parseEndpointUrl(rawInput: string): ParsedEndpoint {
  const trimmed = rawInput.trim();
  const emptyResult: ParsedEndpoint = {
    valid: false,
    origin: '',
    pairUrl: '',
    host: '',
    kind: 'custom',
    label: ''
  };
  if (!trimmed) {
    return emptyResult;
  }

  let normalized = trimmed;
  if (!normalized.startsWith('http://') && !normalized.startsWith('https://')) {
    if (normalized.indexOf('trycloudflare.com') >= 0) {
      normalized = 'https://' + normalized;
    } else {
      normalized = 'http://' + normalized;
    }
  }

  const protoIdx = normalized.indexOf('://');
  if (protoIdx <= 0) {
    return emptyResult;
  }
  const scheme = normalized.substring(0, protoIdx).toLowerCase();
  if (scheme !== 'http' && scheme !== 'https') {
    return emptyResult;
  }

  const afterProto = normalized.substring(protoIdx + 3);
  if (!afterProto || afterProto.startsWith('/')) {
    return emptyResult;
  }
  const slashIdx = afterProto.indexOf('/');
  const queryIdx = afterProto.indexOf('?');
  let authorityEnd = afterProto.length;
  if (slashIdx >= 0 && slashIdx < authorityEnd) {
    authorityEnd = slashIdx;
  }
  if (queryIdx >= 0 && queryIdx < authorityEnd) {
    authorityEnd = queryIdx;
  }
  const authority = afterProto.substring(0, authorityEnd).trim();
  if (!authority || authority.indexOf(' ') >= 0) {
    return emptyResult;
  }

  const colonIdx = authority.lastIndexOf(':');
  const host = colonIdx > 0 ? authority.substring(0, colonIdx).toLowerCase() : authority.toLowerCase();
  const origin = scheme + '://' + authority;

  let kind: ConnectionKind = 'custom';
  if (isPrivateLanHost(host)) {
    kind = 'lan';
  } else if (host.endsWith('.trycloudflare.com') || scheme === 'https') {
    kind = 'tunnel';
  }

  let label = authority;
  if (kind === 'lan') {
    label = '局域网 · ' + authority;
  } else if (host.endsWith('.trycloudflare.com')) {
    const shortSub = host.split('.')[0];
    label = 'Cloudflare 隧道 · ' + shortSub;
  } else if (kind === 'tunnel') {
    label = '公网线路 · ' + host;
  } else {
    label = '自定义 · ' + authority;
  }

  const cleanPairUrl = normalized.replace(/\/+$/, '');
  return {
    valid: true,
    origin: origin,
    pairUrl: cleanPairUrl,
    host: host,
    kind: kind,
    label: label
  };
}

function isPrivateLanHost(host: string): boolean {
  if (host === 'localhost' || host === '127.0.0.1' || host.endsWith('.local')) {
    return true;
  }
  if (host.startsWith('192.168.') || host.startsWith('10.') || host.startsWith('100.')) {
    return true;
  }
  if (host.startsWith('172.')) {
    const parts = host.split('.');
    if (parts.length >= 2) {
      const second = Number(parts[1]);
      if (second >= 16 && second <= 31) {
        return true;
      }
    }
  }
  return false;
}

export class ConnectionStore {
  private pref: preferences.Preferences | null = null;

  init(context: common.UIAbilityContext): void {
    if (this.pref !== null) {
      return;
    }
    try {
      const opts: preferences.Options = { name: PREF_FILE_NAME };
      this.pref = preferences.getPreferencesSync(context, opts);
    } catch {
      this.pref = null;
    }
  }

  loadProfiles(): ConnectionProfile[] {
    if (this.pref === null) {
      return [];
    }
    try {
      const raw = this.pref.getSync(KEY_PROFILES, '[]') as string;
      const parsed = JSON.parse(raw) as ConnectionProfile[];
      if (Array.isArray(parsed)) {
        return parsed.filter((item: ConnectionProfile) => Boolean(item && item.origin));
      }
      return [];
    } catch {
      return [];
    }
  }

  getLineId(profileId: string): string {
    try {
      return (this.pref?.getSync('line_id_' + profileId, '') as string) || '';
    } catch {
      return '';
    }
  }

  rememberLineId(profileId: string, lineId: string): void {
    if (this.pref === null || this.getLineId(profileId) === lineId) {
      return;
    }
    try {
      this.pref.putSync('line_id_' + profileId, lineId);
      this.pref.flush().catch(() => {});
    } catch {
      // A later successful probe can retry saving the identity.
    }
  }

  getActiveProfileId(): string {
    if (this.pref === null) {
      return '';
    }
    try {
      return this.pref.getSync(KEY_ACTIVE_ID, '') as string;
    } catch {
      return '';
    }
  }

  saveProfiles(profiles: ConnectionProfile[], activeId: string): void {
    if (this.pref === null) {
      return;
    }
    const trimmed = profiles.slice(0, MAX_PROFILES);
    try {
      this.pref.putSync(KEY_PROFILES, JSON.stringify(trimmed));
      this.pref.putSync(KEY_ACTIVE_ID, activeId);
      this.pref.flush().catch(() => {});
    } catch {
      // Ignore storage flush errors.
    }
  }

  upsertFromInput(rawUrl: string): ConnectionProfile | null {
    const parsed = parseEndpointUrl(rawUrl);
    if (!parsed.valid) {
      return null;
    }
    const now = Date.now();
    const list = this.loadProfiles();
    let existingIdx = -1;
    for (let i = 0; i < list.length; i++) {
      if (list[i].origin === parsed.origin) {
        existingIdx = i;
        break;
      }
    }

    const profile: ConnectionProfile = {
      id: existingIdx >= 0 ? list[existingIdx].id : ('p_' + now.toString()),
      label: parsed.label,
      kind: parsed.kind,
      origin: parsed.origin,
      pairUrl: parsed.pairUrl,
      lastUsedAt: now
    };

    const nextList: ConnectionProfile[] = [profile];
    for (let i = 0; i < list.length; i++) {
      if (i !== existingIdx) {
        nextList.push(list[i]);
      }
    }
    this.saveProfiles(nextList, profile.id);
    return profile;
  }

  removeProfile(profileId: string): ConnectionProfile[] {
    const list = this.loadProfiles();
    const nextList: ConnectionProfile[] = [];
    for (let i = 0; i < list.length; i++) {
      if (list[i].id !== profileId) {
        nextList.push(list[i]);
      }
    }
    let nextActive = this.getActiveProfileId();
    if (nextActive === profileId) {
      nextActive = nextList.length > 0 ? nextList[0].id : '';
    }
    this.saveProfiles(nextList, nextActive);
    return nextList;
  }

  setActiveProfile(profileId: string): ConnectionProfile | null {
    const list = this.loadProfiles();
    let target: ConnectionProfile | null = null;
    for (let i = 0; i < list.length; i++) {
      if (list[i].id === profileId) {
        list[i].lastUsedAt = Date.now();
        target = list[i];
        break;
      }
    }
    if (target !== null) {
      this.saveProfiles(list, target.id);
    }
    return target;
  }
}

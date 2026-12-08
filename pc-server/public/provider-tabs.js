import {
  KNOWN_ACP_PROVIDER_META,
  PROVIDER_META,
  getDynamicProviderIds,
  providerDisplayName,
  providerShortBadge,
} from "./instance-switcher.js?v=20261203u";

export const PROVIDER_TABS_PREF_KEY = "agentControl.hiddenProviderTabs.v1";
const coreProviders = Object.keys(PROVIDER_META).filter((id) => id !== "all");

function escapeHtml(text = "") {
  return String(text ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function resolveActiveProviderList(activeProviders = null) {
  const seen = new Set(coreProviders);
  const out = [...coreProviders];
  const extra = Array.isArray(activeProviders)
    ? activeProviders.map((item) => (typeof item === "string" ? item : item?.id)).filter(Boolean)
    : getDynamicProviderIds();
  for (const id of extra) {
    if (id === "all" || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

function resolveKnownStoredProviderSet(activeProviders = null) {
  const set = new Set([
    ...resolveActiveProviderList(activeProviders),
    ...Object.keys(KNOWN_ACP_PROVIDER_META),
  ]);
  return set;
}

export function hasSavedProviderTabsPref(storage) {
  try {
    return (storage || globalThis.localStorage).getItem(PROVIDER_TABS_PREF_KEY) !== null;
  } catch { return false; }
}

function isProviderTabProfileAvailable(profile) {
  if (!profile) return false;
  if (profile.installed === false) return false;
  if (profile.online === false) return false;
  if (profile.health?.disabled) return false;
  if (profile.health?.status === "unavailable") return false;
  if (profile.quota?.status === "unavailable") return false;
  if (profile.authenticated === false) return false;
  if (profile.account?.signedIn === false) return false;
  return (
    Boolean(profile?.account?.signedIn || profile?.authenticated)
    || (Boolean(profile?.autoDiscovered || profile?.customConfigured) && Boolean(profile?.installed && profile?.online))
    || (profile?.provider === "qoder" && Boolean(profile?.installed && profile?.online))
  );
}

export function computeDefaultHiddenProviderTabs(profiles = [], activeProviders = null) {
  if (!Array.isArray(profiles) || profiles.length === 0) return [];
  const providers = resolveActiveProviderList(activeProviders);
  return providers.filter((id) => !profiles.some(
    (profile) => profile?.provider === id && isProviderTabProfileAvailable(profile),
  ));
}

export function loadHiddenProviderTabs(storage, activeProviders = null) {
  try {
    const value = JSON.parse((storage || globalThis.localStorage).getItem(PROVIDER_TABS_PREF_KEY) || "[]");
    const allowed = resolveKnownStoredProviderSet(activeProviders);
    return Array.isArray(value) ? [...allowed].filter((id) => value.includes(id)) : [];
  } catch { return []; }
}

export function saveHiddenProviderTabs(hidden, storage, activeProviders = null) {
  const allowed = resolveKnownStoredProviderSet(activeProviders);
  try {
    (storage || globalThis.localStorage).setItem(
      PROVIDER_TABS_PREF_KEY,
      JSON.stringify([...allowed].filter((id) => hidden.includes(id))),
    );
  } catch {}
}

const PROVIDER_TABS_CONFIG_ICON_SVG = `<svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M2.5 4.75h11M2.5 11.25h11" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/><circle cx="5.75" cy="4.75" r="1.65" fill="var(--bg, #0d121a)" stroke="currentColor" stroke-width="1.5"/><circle cx="10.25" cy="11.25" r="1.65" fill="var(--bg, #0d121a)" stroke="currentColor" stroke-width="1.5"/></svg>`;

export function renderProviderTabsHtml(hidden = [], selected = "all", activeProviders = null) {
  const providers = resolveActiveProviderList(activeProviders);
  const tabButtons = ["all", ...providers.filter((id) => !hidden.includes(id))].map((id) => {
    const label = id === "all" ? "全部" : providerDisplayName(id);
    const short = id === "all" ? "全部" : providerShortBadge(id);
    return `<button type="button" role="tab" aria-selected="${id === selected}" class="provider-tab${id === selected ? " is-active" : ""}" data-provider="${escapeHtml(id)}" title="${escapeHtml(label)}">${escapeHtml(short)}</button>`;
  }).join("");
  return `${tabButtons}<button type="button" class="provider-tab-config-btn" data-provider-tabs-config title="配置显示的智能体" aria-label="配置显示的智能体">${PROVIDER_TABS_CONFIG_ICON_SVG}</button>`;
}

export function renderProviderTabsSettingsHtml(hidden = [], activeProviders = null) {
  const providers = resolveActiveProviderList(activeProviders);
  return `<strong>显示智能体入口</strong>${providers.map((id) => `<label><input type="checkbox" data-provider-tab-visible="${escapeHtml(id)}"${hidden.includes(id) ? "" : " checked"}>${escapeHtml(providerDisplayName(id))}</label>`).join("")}
    <span class="provider-tabs-settings-note">仅隐藏筛选入口，会话仍保留在“全部”中。</span>
    <button type="button" data-provider-tabs-reset>全部显示</button>`;
}

export function visibleProviderFilter(selected, hidden = []) {
  return hidden.includes(selected) ? "all" : selected;
}

export function isComposerProfileUsable(profile) {
  if (!profile) return false;
  if (profile.installed === false) return false;
  if (profile.online === false) return false;
  if (profile.health?.disabled) return false;
  if (profile.health?.status === "unavailable") return false;
  if (profile.quota?.status === "unavailable") return false;
  if (profile.authenticated === false) return false;
  if (profile.account?.signedIn === false) return false;
  return true;
}

export function filterComposerProviders(
  visibleProviders = [],
  profiles = [],
  hiddenProviderTabs = [],
) {
  const providers = Array.isArray(visibleProviders) ? visibleProviders : [];
  const hidden = new Set(Array.isArray(hiddenProviderTabs) ? hiddenProviderTabs : []);
  const safeProfiles = Array.isArray(profiles) ? profiles : [];
  const usableProviders = new Set(
    safeProfiles.filter((p) => isComposerProfileUsable(p)).map((p) => p.provider),
  );
  const displayed = providers.filter((id) => !hidden.has(id));
  if (!safeProfiles.length) {
    return displayed.length ? displayed : providers;
  }
  const filtered = displayed.filter((id) => usableProviders.has(id));
  if (filtered.length) return filtered;
  const anyUsable = providers.filter((id) => usableProviders.has(id));
  if (anyUsable.length) return anyUsable;
  return displayed.length ? displayed : providers;
}

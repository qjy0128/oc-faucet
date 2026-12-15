/**
 * Magpie 接入目标：把体检通过的 OC Faucet 模型写入 Magpie 的自定义供应商配置（~/.config/magpie/providers.json）。
 *
 * Magpie 在 providers.json 里保存自定义供应商列表（数组 `providers`），每项形如：
 *   {
 *     id: 'oc-faucet',
 *     name: 'OC Faucet',
 *     icon: 'file:<16位hex>.png' | 'generic',
 *     key: '<apiKey>',
 *     chat: 'http://127.0.0.1:<port>/v1',
 *     responses: 'http://127.0.0.1:<port>/v1',
 *     anthropic: 'http://127.0.0.1:<port>',
 *     baseAPI: 'chat',
 *     countFree: true,
 *     models: [...],
 *     contexts: { ... },
 *     ocFaucetOwner: 'oc-faucet-v1'
 *   }
 *
 * 写入纪律：
 *   - 保留 providers.json 顶层其它字段（groups、searches、deleted 等）和其它供应商；
 *   - 只增删带归属标记（ocFaucetOwner === 'oc-faucet-v1'）的条目；
 *   - 若已有同名 id:'oc-faucet' 但不带归属标记，拒绝覆盖以免破坏用户手写条目；
 *   - 写前备份（同日一份）→ 临时文件原子替换（0600），内容没变不写盘。
 */
import { existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { BridgeError } from './errors.js';
import { assertInstallArgs, writeTextIfChanged } from './target-helpers.js';

export const MAGPIE_PROVIDER_ID = 'oc-faucet';
export const MAGPIE_PROVIDER_NAME = 'OC Faucet';
export const MAGPIE_OWNER = 'oc-faucet-v1';
const LEGACY_MAGPIE_ICON_FILENAME = 'oc-faucet.png';
const APP_ICON_FILE = fileURLToPath(new URL('../desktop/icon.png', import.meta.url));

function providersFile(overrides = {}) {
  return (
    overrides.providersFile ??
    process.env.OCF_MAGPIE_PROVIDERS ??
    join(homedir(), '.config', 'magpie', 'providers.json')
  );
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

async function readProvidersConfig(file) {
  if (!existsSync(file)) return { providers: [] };
  let parsed;
  try {
    parsed = JSON.parse(await readFile(file, 'utf8'));
  } catch {
    throw new BridgeError(
      `Magpie 的供应商配置（${file}）不是合法 JSON。为了不弄丢已有配置，这次没有改动它。`,
      400,
      'magpie_config_corrupt',
    );
  }
  if (!isPlainObject(parsed)) {
    throw new BridgeError(
      `Magpie 的供应商配置（${file}）格式不对：顶层应该是一个 JSON 对象。`,
      400,
      'magpie_config_corrupt',
    );
  }
  if (parsed.providers !== undefined && !Array.isArray(parsed.providers)) {
    throw new BridgeError(
      `Magpie 的供应商配置（${file}）格式不对：providers 应该是数组。`,
      400,
      'magpie_config_corrupt',
    );
  }
  return { ...parsed, providers: Array.isArray(parsed.providers) ? [...parsed.providers] : [] };
}

function isOwnedEntry(entry) {
  return isPlainObject(entry) && entry.id === MAGPIE_PROVIDER_ID && entry.ocFaucetOwner === MAGPIE_OWNER;
}

async function syncMagpieIcon(providersFilePath, previousIcon, overrides = {}) {
  const srcFile = typeof overrides.iconFile === 'string' && overrides.iconFile ? overrides.iconFile : APP_ICON_FILE;
  let iconBytes;
  try {
    iconBytes = await readFile(srcFile);
  } catch {
    return 'generic';
  }
  if (!iconBytes?.length) return 'generic';

  // Magpie 后端 GET /api/icons/{name} 严格校验 ^[0-9a-f]{16}\.(png|svg)$
  const fileName = `${createHash('sha256').update(iconBytes).digest('hex').slice(0, 16)}.png`;
  const iconsDir = join(dirname(providersFilePath), 'icons');
  const dest = join(iconsDir, fileName);
  try {
    await mkdir(iconsDir, { recursive: true });
    let same = false;
    if (existsSync(dest)) {
      const current = await readFile(dest).catch(() => null);
      same = Boolean(current && current.equals(iconBytes));
    }
    if (!same) {
      const tmp = `${dest}.tmp-${process.pid}`;
      await writeFile(tmp, iconBytes, { mode: 0o644 });
      await rename(tmp, dest);
    }
    if (typeof previousIcon === 'string' && previousIcon.startsWith('file:')) {
      const prevName = previousIcon.slice(5);
      if (prevName && prevName !== fileName) {
        await rm(join(iconsDir, prevName), { force: true }).catch(() => {});
      }
    }
    await rm(join(iconsDir, LEGACY_MAGPIE_ICON_FILENAME), { force: true }).catch(() => {});
    return `file:${fileName}`;
  } catch {
    return 'generic';
  }
}

function buildProviderEntry(models, { port, apiKey, icon = 'generic' }) {
  const contexts = {};
  for (const m of models) {
    if (Number.isFinite(m?.contextWindow) && m.contextWindow > 0) {
      contexts[m.id] = m.contextWindow;
    }
  }
  return {
    id: MAGPIE_PROVIDER_ID,
    name: MAGPIE_PROVIDER_NAME,
    icon,
    key: apiKey,
    chat: `http://127.0.0.1:${port}/v1`,
    responses: `http://127.0.0.1:${port}/v1`,
    anthropic: `http://127.0.0.1:${port}`,
    baseAPI: 'chat',
    countFree: true,
    models: models.map((m) => m.id),
    ...(Object.keys(contexts).length ? { contexts } : {}),
    ocFaucetOwner: MAGPIE_OWNER,
  };
}

export function createMagpieTarget(overrides = {}) {
  return {
    id: 'magpie',
    label: 'Magpie',
    protocol: 'openai',
    selectsModels: true,
    preserveContextWindow: true,

    detect() {
      const file = providersFile(overrides);
      return existsSync(file) || existsSync(dirname(file));
    },

    async status() {
      const file = providersFile(overrides);
      if (!existsSync(file)) return { written: false, models: [] };
      const config = await readProvidersConfig(file);
      const entry = config.providers.find(isOwnedEntry);
      if (!entry) return { written: false, models: [] };
      const models = Array.isArray(entry.models) ? entry.models.filter((id) => typeof id === 'string' && id) : [];
      return { written: true, models };
    },

    async install(models, { port, apiKey } = {}) {
      assertInstallArgs(models, { port, apiKey }, 'Magpie');

      const file = providersFile(overrides);
      const config = await readProvidersConfig(file);

      const conflict = config.providers.find(
        (entry) => isPlainObject(entry) && entry.id === MAGPIE_PROVIDER_ID && !isOwnedEntry(entry),
      );
      if (conflict) {
        throw new BridgeError(
          `Magpie 配置里已有 id 为「${MAGPIE_PROVIDER_ID}」的自定义供应商，但不是 OC Faucet 写入的。为保护原配置，这次没有覆盖它。`,
          409,
          'magpie_provider_conflict',
        );
      }

      const idx = config.providers.findIndex(isOwnedEntry);
      const previousIcon = idx >= 0 ? config.providers[idx].icon : null;
      const icon = await syncMagpieIcon(file, previousIcon, overrides);
      const nextEntry = buildProviderEntry(models, { port, apiKey, icon });
      if (idx >= 0) {
        config.providers[idx] = nextEntry;
      } else {
        config.providers.push(nextEntry);
      }

      if (Array.isArray(config.deleted)) {
        config.deleted = config.deleted.filter((item) => item?.id !== MAGPIE_PROVIDER_ID);
      }

      const result = await writeTextIfChanged(file, `${JSON.stringify(config, null, 2)}\n`);
      return { added: models.length, changed: result.changed };
    },

    async uninstall() {
      const file = providersFile(overrides);
      if (!existsSync(file)) return { removed: 0, changed: false };
      const config = await readProvidersConfig(file);
      const before = config.providers.length;
      const removedEntries = config.providers.filter(isOwnedEntry);
      const kept = config.providers.filter((entry) => !isOwnedEntry(entry));
      if (kept.length === before) return { removed: 0, changed: false };

      config.providers = kept;
      const result = await writeTextIfChanged(file, `${JSON.stringify(config, null, 2)}\n`);
      const iconsDir = join(dirname(file), 'icons');
      for (const entry of removedEntries) {
        if (typeof entry.icon === 'string' && entry.icon.startsWith('file:')) {
          const prevName = entry.icon.slice(5);
          if (prevName) await rm(join(iconsDir, prevName), { force: true }).catch(() => {});
        }
      }
      await rm(join(iconsDir, LEGACY_MAGPIE_ICON_FILENAME), { force: true }).catch(() => {});
      return { removed: before - kept.length, changed: result.changed };
    },
  };
}

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createMagpieTarget, MAGPIE_OWNER, MAGPIE_PROVIDER_ID } from '../src/target-magpie.js';
import { createTargets } from '../src/targets.js';
import { Bridge } from '../src/main.js';

test('createTargets registers Magpie plus all 10 AI coding clients', () => {
  const targets = createTargets();
  const ids = targets.map((t) => t.id);
  assert.deepEqual(ids, [
    'magpie',
    'zcode',
    'dsh',
    'qoder',
    'qoder-cn',
    'workbuddy',
    'codebuddy',
    'pi',
    'kimi',
    'claude',
    'codex',
  ]);
});

test('Magpie target preserves existing providers/groups/deleted and installs/uninstalls cleanly', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ocf-magpie-'));
  const providersFile = join(dir, 'providers.json');

  await writeFile(
    providersFile,
    JSON.stringify(
      {
        providers: [
          { id: 'zenmux', name: 'Zenmux', chat: 'https://zenmux.ai/api/v1', models: ['google/gemini-4-hydrogen'] },
        ],
        groups: [{ id: 'smart-split', members: ['zenmux/google/gemini-4-hydrogen'] }],
        deleted: [{ id: MAGPIE_PROVIDER_ID, name: 'Old' }],
      },
      null,
      2,
    ),
  );

  const target = createMagpieTarget({ providersFile });
  const models = [
    { id: 'opencode/glm-5.3-flash-free', name: 'GLM-5.3 Flash', contextWindow: 200000 },
    { id: 'opencode/deepseek-v4.1-flash-free', name: 'DeepSeek V4.1 Flash', contextWindow: 128000 },
  ];

  try {
    assert.equal(target.detect(), true);
    assert.deepEqual(await target.status(), { written: false, models: [] });

    const installed = await target.install(models, { port: 41982, apiKey: 'ocf-test-key' });
    assert.equal(installed.added, 2);
    assert.equal(installed.changed, true);

    const statusAfter = await target.status();
    assert.deepEqual(statusAfter, {
      written: true,
      models: ['opencode/glm-5.3-flash-free', 'opencode/deepseek-v4.1-flash-free'],
    });

    const raw = JSON.parse(await readFile(providersFile, 'utf8'));
    assert.equal(raw.providers.length, 2);
    assert.equal(raw.providers[0].id, 'zenmux');
    assert.equal(raw.groups.length, 1);
    assert.equal(raw.deleted.length, 0);

    const ours = raw.providers[1];
    assert.equal(ours.id, MAGPIE_PROVIDER_ID);
    assert.equal(ours.name, 'OC Faucet');
    assert.match(ours.icon, /^file:[0-9a-f]{16}\.png$/);
    const iconName = ours.icon.slice(5);
    assert.equal(existsSync(join(dir, 'icons', iconName)), true);
    assert.equal(ours.ocFaucetOwner, MAGPIE_OWNER);
    assert.equal(ours.chat, 'http://127.0.0.1:41982/v1');
    assert.equal(ours.responses, 'http://127.0.0.1:41982/v1');
    assert.equal(ours.anthropic, 'http://127.0.0.1:41982');
    assert.equal(ours.key, 'ocf-test-key');
    assert.deepEqual(ours.contexts, {
      'opencode/glm-5.3-flash-free': 200000,
      'opencode/deepseek-v4.1-flash-free': 128000,
    });

    const idempotent = await target.install(models, { port: 41982, apiKey: 'ocf-test-key' });
    assert.equal(idempotent.changed, false);

    const uninstalled = await target.uninstall();
    assert.equal(uninstalled.removed, 1);
    assert.equal(uninstalled.changed, true);
    assert.equal(existsSync(join(dir, 'icons', iconName)), false);
    assert.deepEqual(await target.status(), { written: false, models: [] });

    const afterRaw = JSON.parse(await readFile(providersFile, 'utf8'));
    assert.equal(afterRaw.providers.length, 1);
    assert.equal(afterRaw.providers[0].id, 'zenmux');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('Magpie target refuses to overwrite unmanaged oc-faucet provider entry', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ocf-magpie-conflict-'));
  const providersFile = join(dir, 'providers.json');
  await writeFile(
    providersFile,
    JSON.stringify({
      providers: [{ id: MAGPIE_PROVIDER_ID, name: 'Custom User Entry', chat: 'http://localhost:9999/v1', models: [] }],
    }),
  );

  const target = createMagpieTarget({ providersFile });
  try {
    await assert.rejects(
      () => target.install([{ id: 'opencode/glm-5.3-flash-free', name: 'GLM' }], { port: 41982, apiKey: 'ocf-key' }),
      /magpie_provider_conflict|没有覆盖/,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('Bridge → Magpie：contexts 按 OpenCode 当前生效窗口写入，不被客户端 128k 上限截断', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ocf-magpie-bridge-'));
  const providersFile = join(dir, 'providers.json');
  const previousDataDir = process.env.OCF_DATA_DIR;
  process.env.OCF_DATA_DIR = join(dir, 'data');

  const makeModel = (id, contextWindow) => ({
    id,
    providerID: 'opencode',
    modelID: id.slice('opencode/'.length),
    name: id,
    free: true,
    reasoning: false,
    images: false,
    contextWindow,
    upstreamContextWindow: contextWindow,
    contextWindowOverride: null,
  });

  try {
    const models = [
      makeModel('opencode/deepseek-v4.1-flash-free', 200_000),
      makeModel('opencode/hy4-flash-free', 200_000),
    ];
    const bridge = new Bridge({ log: () => {}, targets: [createMagpieTarget({ providersFile })] });
    bridge.state.port = 41982;
    bridge.state.apiKey = 'ocf-test-key';
    bridge.state.models = models;
    for (const model of models) {
      bridge.state.verdicts.set(model.id, { verdict: 'tool', note: '' });
    }

    await bridge.installTarget('magpie', {
      modelIds: ['opencode/deepseek-v4.1-flash-free', 'opencode/hy4-flash-free'],
    });
    let raw = JSON.parse(await readFile(providersFile, 'utf8'));
    let ours = raw.providers.find((entry) => entry.id === MAGPIE_PROVIDER_ID);
    assert.deepEqual(ours.contexts, {
      'opencode/deepseek-v4.1-flash-free': 200_000,
      'opencode/hy4-flash-free': 200_000,
    });

    // 用户把其中一个模型改到 1M，OpenCode 确认后重写已接入的 Magpie
    bridge.state.models = bridge.state.models.map((model) =>
      model.id === 'opencode/deepseek-v4.1-flash-free'
        ? { ...model, contextWindow: 1_000_000, contextWindowOverride: 1_000_000 }
        : model,
    );
    await bridge.installTarget('magpie');
    raw = JSON.parse(await readFile(providersFile, 'utf8'));
    ours = raw.providers.find((entry) => entry.id === MAGPIE_PROVIDER_ID);
    assert.deepEqual(ours.contexts, {
      'opencode/deepseek-v4.1-flash-free': 1_000_000,
      'opencode/hy4-flash-free': 200_000,
    });
  } finally {
    if (previousDataDir === undefined) delete process.env.OCF_DATA_DIR;
    else process.env.OCF_DATA_DIR = previousDataDir;
    await rm(dir, { recursive: true, force: true });
  }
});

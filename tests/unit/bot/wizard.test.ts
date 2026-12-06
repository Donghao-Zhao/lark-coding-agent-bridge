import { registerApp } from '@larksuite/channel';
import { afterEach, expect, it, vi } from 'vitest';
import { runRegistrationWizard } from '../../../src/bot/wizard';

vi.mock('@larksuite/channel', () => ({ registerApp: vi.fn() }));
afterEach(() => vi.restoreAllMocks());

it.each([
  { openId: 'ou_fixture', message: 'Creator: ou_fixture（Lark 应用 owner' },
  { openId: undefined, message: '未拿到扫码用户的 open_id。启动后会通过应用 API 查询 owner' },
])('explains profile access when the scanner open_id is $openId', async ({ openId, message }) => {
  vi.mocked(registerApp).mockResolvedValueOnce({
    client_id: 'cli_fixture',
    client_secret: 'synthetic',
    user_info: { open_id: openId, tenant_brand: 'lark' },
  });
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  await expect(runRegistrationWizard()).resolves.toEqual({
    accounts: { app: { id: 'cli_fixture', secret: 'synthetic', tenant: 'lark' } },
  });

  const output = log.mock.calls.map(([line]) => line as string);
  expect(output.join('\n')).not.toContain('自动豁免');
  const ownerLines = output.filter(line => line.includes('Creator:') || line.includes('未拿到扫码用户的 open_id'));
  expect(ownerLines).toHaveLength(1);
  expect(ownerLines[0]).toContain(message);
  expect(ownerLines[0]).toContain('实际访问权限以保存后的 profile 为准');
});

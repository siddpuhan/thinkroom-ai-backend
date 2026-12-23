import { spawnSync } from 'node:child_process';

const testEnv = {
  ...process.env,
  NODE_ENV: 'test',
  SUPABASE_URL: 'https://example.supabase.co',
  SUPABASE_ANON_KEY: 'test-anon-key',
  SUPABASE_SERVICE_ROLE_KEY: 'test-service-role-key',
  DATABASE_URL: 'postgresql://test:test@localhost:5432/test',
  GROQ_API_KEY: 'test-key',
};

const result = spawnSync(process.execPath, [
  '--loader', 'ts-node/esm', '--test',
  'test-extraction-contract.ts', 'test-task-intelligence.ts',
], { env: testEnv, stdio: 'inherit', windowsHide: true });

process.exit(result.status ?? 1);

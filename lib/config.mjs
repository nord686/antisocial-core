function parseHm(value, fallback) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(value || '').trim());
  if (!m) return fallback;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h > 24 || min > 59 || (h === 24 && min !== 0)) return fallback;
  return h * 60 + min;
}

export const config = {
  geminiKey: process.env.GEMINI_API_KEY || '',
  groqKey: process.env.GROQ_API_KEY || '',
  cerebrasKey: process.env.CEREBRAS_API_KEY || '',
  openrouterKey: process.env.OPENROUTER_API_KEY || '',
  cohereKey: process.env.COHERE_API_KEY || '',
  cfToken: process.env.CF_WORKERS_AI_TOKEN || '',
  cfAccountId: process.env.CF_ACCOUNT_ID || '7bdb7a06adfd7485b20228829b92107a',
  renderToken: process.env.RENDER_API_TOKEN || '',
  vaultRepo: process.env.VAULT_REPO || 'antisocial-vault',
  reserveName: process.env.RESERVE_SERVICE_NAME || 'antisocial-core-reserve',
  infraShardMB: Number(process.env.INFRA_SHARD_MB || 350),
  infraEveryMin: Math.max(30, Number(process.env.INFRA_EVERY_MIN || 360)),
  githubToken: process.env.GITHUB_TOKEN || '',
  stateRepo: process.env.STATE_REPO || 'nord686/antisocial-state',
  workspaceDir: process.env.WORKSPACE_DIR || '/app/state',
  secretsDir: process.env.SECRETS_DIR || '/app/secrets',
  coreSecret: process.env.CORE_SECRET || '',
  syncSecret: process.env.SYNC_SECRET || '',
  workerUrl: (process.env.WORKER_URL || '').replace(/\/+$/, ''),
  workerSecret: process.env.WORKER_SECRET || '',
  surgeNetrcB64: process.env.SURGE_NETRC_B64 || '',
  surgeDomain: process.env.SURGE_DOMAIN || 'andymoro.surge.sh',
  indexNowKey: process.env.INDEXNOW_KEY || '0b722f6b14b83f40821de723a5e21b5a',
  geminiModel: process.env.GEMINI_MODEL || 'gemini-3.5-flash',
  groqModel: process.env.GROQ_MODEL || 'openai/gpt-oss-120b',
  tz: 'Europe/Istanbul',
  deviceFreshMinutes: Number(process.env.DEVICE_FRESH_MINUTES || 20),
  minIntervalMinutesDay: Number(process.env.MIN_INTERVAL_DAY || 20),
  minIntervalMinutesNight: Number(process.env.MIN_INTERVAL_NIGHT || 20),
  allowGmailSend: process.env.ALLOW_GMAIL_SEND === '1',
  // Safe default: core runs read-only test ticks and never replaces Anti Social until explicitly disabled.
  testMode: process.env.CORE_TEST_MODE !== '0',
  // Test-mode self-learning loop (safe local-only skill/memory edits; no real work).
  selfLearnEnabled: process.env.SELF_LEARN_ENABLED === '1',
  selfLearnEveryMin: Math.max(2, Number(process.env.SELF_LEARN_EVERY_MIN || 10)),
  selfLearnUntil: process.env.SELF_LEARN_UNTIL || '',
  // Quota-bypass & self-expanding infrastructure (all inside existing process).
  embedProviders: (process.env.EMBED_PROVIDERS || 'cloudflare,gemini,local').split(',').map((s) => s.trim()).filter(Boolean),
  reserveTarget: Math.max(0, Number(process.env.RESERVE_COUNT ?? 0)),
  infraMaxShards: Math.max(1, Number(process.env.INFRA_MAX_SHARDS || 48)),
  practiceEveryMin: Math.max(5, Number(process.env.TEST_PRACTICE_EVERY_MIN || 60)),
  // Autonomous background work (self-learning, practice, ticks, provisioning, arena, infra)
  // is allowed only inside this daily window in the config.tz timezone; outside it the core is
  // reserved for the user's own requests.
  backgroundStartMin: parseHm(process.env.CORE_BACKGROUND_START || '02:00', 2 * 60),
  backgroundEndMin: parseHm(process.env.CORE_BACKGROUND_END || '06:00', 6 * 60),
  mailBridgeUrl: process.env.MAIL_BRIDGE_URL || '',
  mailBridgeToken: process.env.MAIL_BRIDGE_TOKEN || '',
  maxGmailSendsPerDay: Number(process.env.MAX_GMAIL_SENDS_PER_DAY || 3),
  startedAt: Date.now(),
};

export function istanbulNow(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: config.tz,
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', weekday: 'long', hour12: false,
  }).formatToParts(date);
  const o = {};
  for (const p of parts) o[p.type] = p.value;
  return {
    date: `${o.year}-${o.month}-${o.day}`,
    time: `${o.hour}:${o.minute}`,
    hour: Number(o.hour),
    weekday: o.weekday,
    iso: `${o.year}-${o.month}-${o.day}T${o.hour}:${o.minute}:00`,
  };
}

export function backgroundWindowInfo(date = new Date()) {
  const t = istanbulNow(date);
  const cur = t.hour * 60 + Number(String(t.time).slice(3, 5));
  const start = config.backgroundStartMin;
  const end = config.backgroundEndMin;
  const open = start === end ? true : (start < end ? (cur >= start && cur < end) : (cur >= start || cur < end));
  const fmt = (v) => String(Math.floor(v / 60)).padStart(2, '0') + ':' + String(v % 60).padStart(2, '0');
  return { open, now: t.time, start: fmt(start), end: fmt(end), tz: config.tz };
}

export function inBackgroundWindow(date = new Date()) {
  return backgroundWindowInfo(date).open;
}

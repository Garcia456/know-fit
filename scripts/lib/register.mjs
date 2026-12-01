import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

async function json(res) {
  return res.json().catch(() => null);
}

export function readRegistrationCode(
  email,
  outboxDir = process.env.MAIL_OUTBOX_DIR ?? '.mail-outbox',
) {
  const file = resolve(outboxDir, 'outbox.jsonl');
  let raw;
  try {
    raw = readFileSync(file, 'utf8');
  } catch {
    return null;
  }
  const lines = raw.trim().split('\n').reverse();
  for (const line of lines) {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      continue;
    }
    if (message.to !== email) continue;
    const match = /验证码：(\d{6})/.exec(String(message.text ?? ''));
    if (match) return match[1];
  }
  return null;
}

export async function requestRegistrationCode(apiBase, email) {
  const res = await fetch(`${apiBase}/auth/register/code`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email }),
  });
  return { status: res.status, body: await json(res), headers: res.headers };
}

export async function registerWithCode(
  apiBase,
  { email, password, nickname },
  { outboxDir } = {},
) {
  const sent = await requestRegistrationCode(apiBase, email);
  if (sent.status !== 200) {
    return { ...sent, stage: 'code' };
  }
  const code = readRegistrationCode(email, outboxDir);
  if (!code) {
    return { status: 0, body: null, headers: new Headers(), stage: 'outbox' };
  }
  const res = await fetch(`${apiBase}/auth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, password, nickname, code }),
  });
  return { status: res.status, body: await json(res), headers: res.headers, stage: 'register' };
}

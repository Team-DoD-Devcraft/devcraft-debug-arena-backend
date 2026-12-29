import dotenv from 'dotenv';
import { readFileSync } from 'node:fs';
import { isValidTimeZone } from '../leaderboard/periods.js';
import type { LeaderboardScheduleConfig } from '../leaderboard/service.js';

type NodeEnvironment = 'development' | 'test' | 'staging' | 'production';

export function isDeployedEnv(env: NodeJS.ProcessEnv): boolean {
  return env.NODE_ENV === 'production' || env.NODE_ENV === 'staging';
}

export function requestsPerMinute(value = '120'): number {
  const limit = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(limit) || limit < 1) {
    throw new Error('RATE_LIMIT_PER_MINUTE must be a positive integer.');
  }
  return limit;
}

interface Config {
  port: number;
  mongoUri: string;
  nodeEnv: NodeEnvironment;
  frontendOrigin: string;
}

export function optionalServiceUrl(env: NodeJS.ProcessEnv, key: string): URL | undefined {
  const raw = env[key]?.trim();
  if (!raw) return undefined;
  const parsed = URL.parse(raw);
  const loopback = parsed && ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname);
  if (!parsed || parsed.username || parsed.password || parsed.hash
      || !(parsed.protocol === 'https:' || (!isDeployedEnv(env) && parsed.protocol === 'http:' && loopback))) {
    throw new Error(`${key} must be an HTTPS endpoint (or loopback HTTP in non-deployed environments).`);
  }
  return parsed;
}

export function certificationUrl(env: NodeJS.ProcessEnv): URL | undefined {
  return optionalServiceUrl(env, 'CERTIFICATION_URL');
}

export function evaluatorTimeoutMs(value = '3000'): number {
  const parsed = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(parsed) || parsed < 50 || parsed > 3000) {
    throw new Error('EVALUATOR_TIMEOUT_MS must be an integer between 50 and 3000.');
  }
  return parsed;
}

export type EvaluatorMode = 'docker' | 'isolated-process-dev';

export function evaluatorMode(env: NodeJS.ProcessEnv): EvaluatorMode {
  const raw = (env.EVALUATOR_MODE ?? 'docker').trim();
  if (raw === 'docker') return 'docker';
  if (raw === 'isolated-process-dev') {
    if (isDeployedEnv(env)) {
      throw new Error('EVALUATOR_MODE=isolated-process-dev is prohibited in staging and production.');
    }
    return 'isolated-process-dev';
  }
  throw new Error('EVALUATOR_MODE must be docker (or isolated-process-dev in non-production).');
}

export function evaluatorImage(env: NodeJS.ProcessEnv): string {
  const raw = (env.EVALUATOR_IMAGE ?? 'devcraft-arena-evaluator:latest').trim();
  if (!raw || raw.length > 200 || !/^[a-zA-Z0-9][a-zA-Z0-9._:/@-]*$/.test(raw)) {
    throw new Error('EVALUATOR_IMAGE must be a valid Docker image reference.');
  }
  return raw;
}

export function evaluatorRuntimeDigest(env: NodeJS.ProcessEnv): string {
  const raw = env.EVALUATOR_RUNTIME_DIGEST?.trim() ?? '';
  if (!/^sha256:[0-9a-f]{64}$/.test(raw)) throw new Error('EVALUATOR_RUNTIME_DIGEST must be a pinned sha256 digest.');
  return raw;
}

export function evaluatorWorkerUrl(env: NodeJS.ProcessEnv): URL {
  const raw = env.EVALUATOR_WORKER_URL?.trim() ?? '';
  const parsed = URL.parse(raw);
  const loopback = parsed && ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname);
  if (!parsed || parsed.username || parsed.password || parsed.hash || raw.includes('?') || parsed.pathname !== '/evaluate'
      || !(parsed.protocol === 'https:' || (!isDeployedEnv(env) && parsed.protocol === 'http:' && loopback))) {
    throw new Error('EVALUATOR_WORKER_URL must be an HTTPS /evaluate endpoint (or loopback HTTP outside deployed environments).');
  }
  return parsed;
}

export function evaluatorWorkerSecret(env: NodeJS.ProcessEnv): string {
  const file = env.EVALUATOR_WORKER_SHARED_SECRET_FILE?.trim();
  const raw = file ? readFileSync(file, 'utf8').trim() : (env.EVALUATOR_WORKER_SHARED_SECRET?.trim() ?? '');
  if (raw.length < 32 || raw.length > 512) throw new Error('EVALUATOR_WORKER_SHARED_SECRET must contain 32-512 characters.');
  return raw;
}

export function evaluatorMaxConcurrency(env: NodeJS.ProcessEnv): number {
  const raw = env.EVALUATOR_MAX_CONCURRENCY?.trim() ?? '4';
  const parsed = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(parsed) || parsed < 1 || parsed > 16) {
    throw new Error('EVALUATOR_MAX_CONCURRENCY must be an integer between 1 and 16.');
  }
  return parsed;
}

export function leaderboardScheduleConfig(env: NodeJS.ProcessEnv): LeaderboardScheduleConfig {
  const timeZone = (env.LEADERBOARD_TIMEZONE ?? 'Asia/Colombo').trim();
  if (!timeZone || !isValidTimeZone(timeZone)) {
    throw new Error('LEADERBOARD_TIMEZONE must be a valid IANA timezone (default: Asia/Colombo).');
  }
  const hourRaw = (env.LEADERBOARD_PUBLISH_HOUR ?? '0').trim();
  const minuteRaw = (env.LEADERBOARD_PUBLISH_MINUTE ?? '0').trim();
  const hour = Number(hourRaw);
  const minute = Number(minuteRaw);
  if (!/^\d+$/.test(hourRaw) || !Number.isInteger(hour) || hour < 0 || hour > 23) {
    throw new Error('LEADERBOARD_PUBLISH_HOUR must be an integer between 0 and 23.');
  }
  if (!/^\d+$/.test(minuteRaw) || !Number.isInteger(minute) || minute < 0 || minute > 59) {
    throw new Error('LEADERBOARD_PUBLISH_MINUTE must be an integer between 0 and 59.');
  }
  return { timeZone, hour, minute };
}

export function loadConfig(): Config {
  dotenv.config({ quiet: true });

  const portText = process.env.PORT ?? '5003';
  const port = Number(portText);
  if (!/^\d+$/.test(portText) || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('PORT must be an integer between 1 and 65535.');
  }

  const nodeEnv = process.env.NODE_ENV ?? 'development';
  if (nodeEnv !== 'development' && nodeEnv !== 'test' && nodeEnv !== 'staging' && nodeEnv !== 'production') {
    throw new Error('NODE_ENV must be development, test, staging, or production.');
  }

  const frontendUrl = URL.parse(process.env.FRONTEND_URL ?? 'http://localhost:5173');
  if (!frontendUrl || !['http:', 'https:'].includes(frontendUrl.protocol)
      || frontendUrl.username || frontendUrl.password || frontendUrl.pathname !== '/'
      || frontendUrl.search || frontendUrl.hash) {
    throw new Error('FRONTEND_URL must be an HTTP or HTTPS origin.');
  }

  const mongoUri = process.env.MONGO_URI?.trim();
  if (!mongoUri) {
    throw new Error('Set MONGO_URI in the local environment before connecting to MongoDB.');
  }
  // The MongoDB driver validates the remaining URI syntax and options before connecting.
  if (!/^mongodb(?:\+srv)?:\/\/[^/?#]+/.test(mongoUri) || /[<>\s#]/.test(mongoUri)) {
    throw new Error('MONGO_URI must be a MongoDB connection string with placeholders replaced and special characters encoded.');
  }

  return { port, mongoUri, nodeEnv, frontendOrigin: frontendUrl.origin };
}

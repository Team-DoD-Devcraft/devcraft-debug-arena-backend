import { readFileSync } from 'node:fs';
import * as http from 'node:http';
import * as https from 'node:https';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';

interface HealthProbeOptions {
  hostname: string;
  port: string;
  path: string;
  servername?: string;
  rejectUnauthorized?: boolean;
  ca?: Buffer;
}

export function evaluatorWorkerHealthProbeOptions(env: NodeJS.ProcessEnv = process.env): {
  client: typeof http | typeof https;
  options: HealthProbeOptions;
} {
  const tlsCertFile = env.EVALUATOR_WORKER_TLS_CERT_FILE?.trim();
  const tlsCaFile = env.EVALUATOR_WORKER_TLS_CA_FILE?.trim();
  const options: HealthProbeOptions = {
    hostname: '127.0.0.1',
    port: env.EVALUATOR_WORKER_PORT || '5013',
    path: '/health',
  };
  if (!tlsCertFile) return { client: http, options };
  options.servername = env.EVALUATOR_WORKER_TLS_SERVER_NAME || 'localhost';
  options.rejectUnauthorized = true;
  if (tlsCaFile) options.ca = readFileSync(tlsCaFile);
  return { client: https, options };
}

export async function checkEvaluatorWorkerHealth(env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  let probe: ReturnType<typeof evaluatorWorkerHealthProbeOptions>;
  try {
    probe = evaluatorWorkerHealthProbeOptions(env);
  } catch {
    return false;
  }
  return new Promise(resolveHealth => {
    let settled = false;
    const finish = (healthy: boolean) => {
      if (!settled) {
        settled = true;
        resolveHealth(healthy);
      }
    };
    const request = probe.client.get(probe.options, response => {
      response.resume();
      finish(response.statusCode === 200);
    });
    request.setTimeout(4_000, () => {
      request.destroy();
      finish(false);
    });
    request.once('error', () => finish(false));
  });
}

if (fileURLToPath(import.meta.url) === resolve(process.argv[1] ?? '')) {
  void checkEvaluatorWorkerHealth().then(healthy => process.exit(healthy ? 0 : 1));
}

import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { resolveRelease } from './layout.mjs';
import { treeFingerprint } from './release.mjs';
import { createServiceAdapter } from './service-manager.mjs';

export async function configurationFingerprint(p) {
  const hash = createHash('sha256');
  for (const file of [p.env, p.service]) hash.update(await fs.readFile(file)).update('\0');
  return hash.digest('hex');
}

// Called under operation.lock, so another activation cannot race this decision.
export async function checkCurrentDeployment(p, source, runtime, options, dependencies = {}) {
  if (options.cleanInstall || options.fullChecks || options.skipTypecheck) return false;
  const release = await resolveRelease(p);
  if (!release) return false;
  const metadata = JSON.parse(await fs.readFile(path.join(release, 'release.json'), 'utf8'));
  if (!metadata.activatedAt || metadata.typecheckSkipped || metadata.node !== runtime.node || metadata.nodeVersion !== runtime.nodeVersion) return false;
  if (metadata.configurationFingerprint !== await configurationFingerprint(p)) return false;
  const fingerprint = await (dependencies.fingerprint || treeFingerprint)(source);
  if (metadata.treeFingerprint !== fingerprint) return false;
  const adapter = await (dependencies.adapter || createServiceAdapter)(p, release);
  // An unhealthy matching installation needs an explicit repair, not an
  // automatic restart loop on every resumed agent turn.
  await adapter.check(release);
  console.log(`Already deployed and healthy: ${release}. No restart needed. Use --clean-install to rebuild explicitly.`);
  return true;
}

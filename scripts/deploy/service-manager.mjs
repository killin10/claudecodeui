import fs from 'node:fs/promises';
import * as launchd from './launchd.mjs';
import * as systemd from './systemd.mjs';

const manager = p => p.platform === 'linux' ? systemd : launchd;
export const jobStatus = p => manager(p).jobStatus(p);
export const disableService = p => manager(p).disableService(p);
export const createServiceAdapter = (p, release) => p.platform === 'linux'
  ? systemd.createSystemdAdapter(p, release)
  : launchd.createLaunchdAdapter(p, release);

export async function checkEnvironment(p) {
  if (p.platform === 'linux') return systemd.checkSystemdEnvironment();
}

export async function assertOutsideService(p) {
  if (p.platform === 'linux') return systemd.assertOutsideService();
}

export async function isInsideService(p) {
  return p.platform === 'linux' ? systemd.insideService() : false;
}

export async function enableService(p) {
  if (p.platform === 'linux') await systemd.systemctl(['enable', 'local.cloudcli.service']);
}

export async function removeService(p) {
  if (p.platform === 'linux') return systemd.removeService(p);
  await fs.rm(p.plist, { force: true });
}

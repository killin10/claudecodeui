import * as launchd from './launchd.mjs';
import * as systemd from './systemd.mjs';

const manager = p => p.platform === 'linux' ? systemd : launchd;

export const jobStatus = p => manager(p).jobStatus(p);
export const verifyServiceFile = p => manager(p).verifyServiceFile(p);
export const enableService = p => manager(p).enableService(p);
export const disableService = p => manager(p).disableService(p);
export const removeService = p => manager(p).removeService(p);
export const createServiceAdapter = p => manager(p).createServiceAdapter(p);
export const checkEnvironment = p => manager(p).checkEnvironment();
export const assertOutsideService = p => manager(p).assertOutsideService(p);
export const isInsideService = p => manager(p).insideService(p);
export const shouldRunInBackground = (p, options) => manager(p).shouldRunInBackground(p, options);
export const startBackgroundDeployment = (p, source, node, args, execute) =>
  manager(p).startBackgroundDeployment(p, source, node, args, execute);
export const sessionEnvironment = p => manager(p).sessionEnvironment();
export const defaultServicePath = (p, nodePath) => manager(p).defaultServicePath(p, nodePath);

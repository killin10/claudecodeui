import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { findApplicationRoot, getModuleDirectory } from '@/shared/utils.js';

const HELP = `Usage: cloudcli skill path
       cloudcli skill install [--target ABSOLUTE_PATH]

Link the bundled Skill at $HOME/.agents/skills/cloudcli without overwriting anything.
Custom targets must end in /cloudcli under HOME, with existing, non-linked parents.
To remove it, verify the link with readlink against the saved source, then unlink only that link.`;
const SKILL = 'skills/cloudcli';
const DEPLOYMENT = '.local/share/cloudcli';
const NPM_PACKAGE = 'lib/node_modules/@cloudcli-ai/cloudcli';

function requireDirectory(dir: string) {
  if (!fs.lstatSync(dir).isDirectory()) throw new Error(`Expected a real directory: ${dir}`);
}

function requireFile(file: string) {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || !stat.size) throw new Error(`Expected a nonempty regular file: ${file}`);
  fs.accessSync(file, fs.constants.R_OK);
}

function metadata(root: string, name: string) {
  const file = path.join(root, name);
  requireFile(file);
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function within(candidate: string, root: string) {
  return candidate === root || candidate.startsWith(root + path.sep);
}

function resolveSource(root: string, home: string, physicalDeployment: string) {
  const entry = path.join(root, 'dist-server/server/modules/cli/cli.js');
  requireFile(entry);
  if (fs.realpathSync.native(entry) !== entry || metadata(root, 'package.json')?.name !== '@cloudcli-ai/cloudcli') {
    throw new Error(`Invalid CloudCLI package: ${root}`);
  }

  const deployment = path.join(home, DEPLOYMENT);
  let sourceRoot = root;
  if (within(root, physicalDeployment)) {
    const current = path.join(deployment, 'current');
    requireDirectory(deployment);
    requireDirectory(path.join(deployment, 'releases'));
    requireDirectory(root);
    const marker = metadata(deployment, '.managed.json');
    if (path.dirname(root) !== path.join(physicalDeployment, 'releases') ||
        marker?.owner !== 'cloudcli-local-deployment-v1' || marker.home !== home ||
        metadata(root, 'release.json')?.id !== path.basename(root) ||
        !fs.lstatSync(current).isSymbolicLink() || fs.realpathSync.native(current) !== root) {
      throw new Error(`Not the active managed release: ${root}`);
    }
    // The launcher resolves current before exec. Never pin the link to that physical release.
    sourceRoot = current;
  } else {
    const prefix = path.resolve(root, '../../../..');
    const bin = path.join(prefix, 'bin/cloudcli');
    if (root !== path.join(prefix, NPM_PACKAGE) || fs.lstatSync(path.join(root, '.git'), { throwIfNoEntry: false }) ||
        !fs.lstatSync(bin).isSymbolicLink() || fs.realpathSync.native(bin) !== entry) {
      throw new Error(`Not a global npm installation: ${root}`);
    }
  }
  requireDirectory(path.join(root, 'skills'));
  requireDirectory(path.join(root, SKILL));
  requireFile(path.join(root, SKILL, 'SKILL.md'));
  return path.join(sourceRoot, SKILL);
}

function prepareParents(home: string, target: string, create: boolean) {
  let dir = home;
  requireDirectory(dir);
  for (const part of path.relative(home, path.dirname(target)).split(path.sep).filter(Boolean)) {
    dir = path.join(dir, part);
    if (create && !fs.lstatSync(dir, { throwIfNoEntry: false })) {
      try {
        fs.mkdirSync(dir, { mode: 0o700 });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
    }
    requireDirectory(dir);
  }
}

function installLink(source: string, target: string) {
  if (!fs.lstatSync(target, { throwIfNoEntry: false })) {
    try {
      fs.symlinkSync(source, target, 'dir');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  }
  // Recheck even after EEXIST. Do not resolve or read through a stranger's link.
  if (!fs.lstatSync(target).isSymbolicLink() || fs.readlinkSync(target) !== source) {
    throw new Error(`Conflicting Skill target (left unchanged): ${target}`);
  }
}

// Used by both the direct executable and the full CLI application, without service bootstrap or HTTP.
export function runSkillCommand(args: string[], moduleUrl = import.meta.url): number {
  const [command, flag, custom] = args;
  if (command === '--help' && args.length === 1) {
    console.log(HELP);
    return 0;
  }
  const customInstall = command === 'install' && args.length === 3 && flag === '--target';
  if (!customInstall && (args.length !== 1 || (command !== 'path' && command !== 'install'))) {
    console.error(HELP);
    return 2;
  }
  try {
    const home = os.homedir();
    if (!['darwin', 'linux'].includes(process.platform) || !path.isAbsolute(home) || home === '/') {
      throw new Error('Use a personal HOME directory on macOS or Linux.');
    }
    if (customInstall && (!path.isAbsolute(custom) || path.resolve(custom) !== custom || path.basename(custom) !== 'cloudcli' ||
        custom === home || !within(custom, home) || within(custom, path.join(home, DEPLOYMENT)))) {
      console.error('Expected an absolute --target ending in /cloudcli under HOME, outside the deployment.');
      return 2;
    }
    const dir = getModuleDirectory(moduleUrl);
    const root = findApplicationRoot(dir);
    if (!moduleUrl.endsWith('.js') || dir !== path.join(root, 'dist-server/server/modules/cli')) {
      throw new Error('Cannot use a source checkout.');
    }
    const physicalDeployment = path.join(fs.realpathSync.native(home), DEPLOYMENT);
    const source = resolveSource(root, home, physicalDeployment);
    if (command === 'path') {
      console.log(source);
      return 0;
    }
    const target = custom ?? path.join(home, '.agents/skills/cloudcli');
    prepareParents(home, target, !customInstall);
    // Match the filesystem's actual spelling on case-insensitive volumes. Never resolve the leaf.
    const physicalTarget = path.join(fs.realpathSync.native(path.dirname(target)), 'cloudcli');
    if (within(physicalTarget, physicalDeployment) || within(physicalTarget, root)) {
      console.error('The Skill target must be outside the deployment and package.');
      return 2;
    }
    installLink(source, target);
    resolveSource(root, home, physicalDeployment);
    console.log(`Installed Skill: ${target} -> ${source}`);
    return 0;
  } catch (error) {
    console.error(`cloudcli skill: ${error instanceof Error ? error.message : String(error)} Check the selected CLI installation and link before retrying.`);
    return 1;
  }
}

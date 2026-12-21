/** Notifications and the workspace accept only root-relative routes, never URL authorities. */
export function isNotificationPath(value: unknown): value is string {
  // Browsers treat backslashes as slashes and strip embedded tabs/newlines before parsing.
  return typeof value === 'string' && /^\/(?!\/)[^\s\\]*$/u.test(value);
}

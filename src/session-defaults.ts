import { modelAvailable } from './model-picker.js';
import { permissionPatchApplied } from './permission-settings.js';
import { needsConfirmation, permissionAvailable, permissionLabel } from './permission-picker.js';
import { type Codex, type Json, type SessionDefaults } from './types.js';

export function describeDefaults(defaults?: SessionDefaults): string {
  if (!defaults?.model && !defaults?.permissions) return '';
  const { model, permissions } = defaults;
  return '\n\nModel: ' + (model ? [model.model, model.effort, model.serviceTier].filter(Boolean).join(' · ') : 'project default') +
    '\nPermissions: ' + (permissions ? permissionLabel(permissions) : 'project default');
}

export class DefaultsError extends Error {}

export async function validateDefaults(codex: Codex, cwd: string, defaults: SessionDefaults, confirmed: boolean): Promise<void> {
  const { model, permissions } = defaults;
  try {
    if (model && !await modelAvailable(codex, model)) throw new DefaultsError('The selected model, effort or speed is unavailable.');
    if (permissions && (!permissions.permissions || needsConfirmation(permissions) && !confirmed ||
        !codex.creationPermissions || !permissionAvailable(await codex.creationPermissions(cwd), permissions))) {
      throw new DefaultsError('The selected permissions are unavailable or unconfirmed.');
    }
  } catch (error) {
    if (error instanceof DefaultsError) throw error;
    throw new DefaultsError('Could not verify the saved settings with Codex.');
  }
}

export function verifyDefaults(settings: Json | undefined, cwd: string, defaults: SessionDefaults): void {
  const { model, permissions } = defaults;
  const modelMatches = !model || settings?.model === model.model &&
    (model.effort === undefined || settings.reasoningEffort === model.effort) &&
    (settings.serviceTier ?? 'default') === model.serviceTier;
  if (!settings || settings.cwd !== cwd || !modelMatches || permissions && !permissionPatchApplied(settings, permissions)) {
    throw new DefaultsError('Codex did not confirm the requested settings. The conversation was not connected.');
  }
}

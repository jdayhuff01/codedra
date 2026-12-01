// User settings live in VS Code settings; the API key lives in SecretStorage (never in the database).
import * as vscode from 'vscode';
import { DEFAULT_MODELS, isKnownModel } from '../shared/models';
import type { Settings } from '../shared/protocol';

const API_KEY_SECRET = 'flowmap.anthropicApiKey';

type ModelRole = keyof typeof DEFAULT_MODELS;

export class SettingsService {
  constructor(private readonly secrets: vscode.SecretStorage) {}

  get(): Settings {
    return { models: { brief: this.model('brief'), describe: this.model('describe') } };
  }

  async save(settings: Settings): Promise<void> {
    const config = vscode.workspace.getConfiguration('flowmap');
    const target = vscode.ConfigurationTarget.Global;
    for (const role of ['brief', 'describe'] as const) {
      const id = settings.models[role];
      if (!isKnownModel(id)) throw new Error(`Unknown model: ${id}`);
      // Picking the default clears the setting, so a later change to the default applies.
      await config.update(`models.${role}`, id === DEFAULT_MODELS[role] ? undefined : id, target);
    }
  }

  private model(role: ModelRole): string {
    const id = vscode.workspace.getConfiguration('flowmap').get<string>(`models.${role}`);
    return id && isKnownModel(id) ? id : DEFAULT_MODELS[role];
  }

  /** flowmap.descriptionApprovalLimit: ask before updating more descriptions than this at once. Null = unlimited. */
  approvalLimit(): number | null {
    const value = vscode.workspace.getConfiguration('flowmap').get<number | null>('descriptionApprovalLimit');
    return typeof value === 'number' && value >= 1 ? Math.floor(value) : null;
  }

  maxFileSizeBytes(): number {
    const kb = vscode.workspace.getConfiguration('flowmap').get<number>('maxFileSizeKb') ?? 512;
    return Math.max(1, kb) * 1024;
  }

  async getApiKey(): Promise<string | undefined> {
    return (await this.secrets.get(API_KEY_SECRET)) || undefined;
  }

  async setApiKey(key: string): Promise<void> {
    const trimmed = key.trim();
    if (trimmed) await this.secrets.store(API_KEY_SECRET, trimmed);
    else await this.secrets.delete(API_KEY_SECRET);
  }
}

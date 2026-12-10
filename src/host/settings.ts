// User settings live in VS Code settings; the API key lives in SecretStorage (never in the database).
import * as vscode from 'vscode';
import { DEFAULT_MODELS, isKnownModel } from '../shared/models';
import type { AgentEffort, Settings } from '../shared/protocol';

const API_KEY_SECRET = 'codedra.anthropicApiKey';
const AGENT_EFFORTS: readonly AgentEffort[] = ['low', 'medium', 'high', 'xhigh'];
const DEFAULT_AGENT_MODEL = 'claude-sonnet-5-5';
const DEFAULT_AGENT_BUDGET_USD = 5;

type ModelRole = keyof typeof DEFAULT_MODELS;

export class SettingsService {
  constructor(private readonly secrets: vscode.SecretStorage) {}

  get(): Settings {
    return { models: { brief: this.model('brief'), describe: this.model('describe') } };
  }

  async save(settings: Settings): Promise<void> {
    const config = vscode.workspace.getConfiguration('codedra');
    const target = vscode.ConfigurationTarget.Global;
    for (const role of ['brief', 'describe'] as const) {
      const id = settings.models[role];
      if (!isKnownModel(id)) throw new Error(`Unknown model: ${id}`);
      // Picking the default clears the setting, so a later change to the default applies.
      await config.update(`models.${role}`, id === DEFAULT_MODELS[role] ? undefined : id, target);
    }
  }

  private model(role: ModelRole): string {
    const id = vscode.workspace.getConfiguration('codedra').get<string>(`models.${role}`);
    return id && isKnownModel(id) ? id : DEFAULT_MODELS[role];
  }

  /** codedra.descriptionApprovalLimit: ask before updating more descriptions than this at once. Null = unlimited. */
  approvalLimit(): number | null {
    const value = vscode.workspace.getConfiguration('codedra').get<number | null>('descriptionApprovalLimit');
    return typeof value === 'number' && value >= 1 ? Math.floor(value) : null;
  }

  agentModel(): string {
    const id = vscode.workspace.getConfiguration('codedra').get<string>('models.agent');
    return id && isKnownModel(id) ? id : DEFAULT_AGENT_MODEL;
  }

  /** codedra.agentEffort: the effort a new agent session starts with. */
  agentEffort(): AgentEffort {
    const value = vscode.workspace.getConfiguration('codedra').get<AgentEffort>('agentEffort');
    return value && AGENT_EFFORTS.includes(value) ? value : 'medium';
  }

  /** codedra.agentSessionBudgetUsd: what one session may spend before it asks to continue. */
  agentBudgetUsd(): number {
    const value = vscode.workspace.getConfiguration('codedra').get<number>('agentSessionBudgetUsd');
    return typeof value === 'number' && value > 0 ? value : DEFAULT_AGENT_BUDGET_USD;
  }

  /** codedra.secretFiles: the user's own patterns for files the agent must never read, on top of the fixed list. */
  secretFiles(): string[] {
    const value = vscode.workspace.getConfiguration('codedra').get<unknown>('secretFiles');
    return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];
  }

  maxFileSizeBytes(): number {
    const kb = vscode.workspace.getConfiguration('codedra').get<number>('maxFileSizeKb') ?? 512;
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

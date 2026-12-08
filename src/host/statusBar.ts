// Screen 9: status bar item. "Codedra: up to date" / "Scanning…" / "3 stale" / "no map". Click opens the map.
import * as vscode from 'vscode';

export interface MapState {
  scanning: boolean;
  /** An incremental update is running (spec §5). */
  updating?: boolean;
  /** The Update button's LLM work is running. */
  describing?: boolean;
  hasMap: boolean;
  stale: number;
}

export class CodedraStatusBar implements vscode.Disposable {
  private readonly item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 50);

  constructor() {
    this.item.command = 'codedra.open';
    this.item.name = 'Codedra';
  }

  update(state: MapState | null): void {
    if (!state) {
      this.item.hide();
      return;
    }
    if (state.scanning) {
      this.item.text = '$(sync~spin) Codedra: scanning…';
      this.item.tooltip = 'Codedra is mapping this workspace. Click to see progress.';
    } else if (state.describing) {
      this.item.text = '$(sync~spin) Codedra: updating descriptions…';
      this.item.tooltip = 'Codedra is describing what changed. Click to open the map.';
    } else if (state.updating) {
      this.item.text = '$(sync~spin) Codedra: updating map…';
      this.item.tooltip = 'Codedra is updating the map after code changes.';
    } else if (!state.hasMap) {
      this.item.text = '$(type-hierarchy) Codedra: no map';
      this.item.tooltip = 'No code map for this workspace yet. Click to start.';
    } else if (state.stale > 0) {
      this.item.text = `$(warning) Codedra: ${state.stale} to update`;
      this.item.tooltip = `${state.stale} boxes are new or changed since they were described. Click Update on the map (or run "Codedra: Update Descriptions") to describe them. Click to open the map.`;
    } else {
      this.item.text = '$(type-hierarchy) Codedra: up to date';
      this.item.tooltip = 'Click to open the code map.';
    }
    this.item.show();
  }

  dispose(): void {
    this.item.dispose();
  }
}

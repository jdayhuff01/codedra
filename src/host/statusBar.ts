// Screen 9: status bar item. "FlowMap: up to date" / "Scanning…" / "3 stale" / "no map". Click opens the map.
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

export class FlowMapStatusBar implements vscode.Disposable {
  private readonly item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 50);

  constructor() {
    this.item.command = 'flowmap.open';
    this.item.name = 'FlowMap';
  }

  update(state: MapState | null): void {
    if (!state) {
      this.item.hide();
      return;
    }
    if (state.scanning) {
      this.item.text = '$(sync~spin) FlowMap: scanning…';
      this.item.tooltip = 'FlowMap is mapping this workspace. Click to see progress.';
    } else if (state.describing) {
      this.item.text = '$(sync~spin) FlowMap: updating descriptions…';
      this.item.tooltip = 'FlowMap is describing what changed. Click to open the map.';
    } else if (state.updating) {
      this.item.text = '$(sync~spin) FlowMap: updating map…';
      this.item.tooltip = 'FlowMap is updating the map after code changes.';
    } else if (!state.hasMap) {
      this.item.text = '$(type-hierarchy) FlowMap: no map';
      this.item.tooltip = 'No code map for this workspace yet. Click to start.';
    } else if (state.stale > 0) {
      this.item.text = `$(warning) FlowMap: ${state.stale} to update`;
      this.item.tooltip = `${state.stale} boxes are new or changed since they were described. Click Update on the map (or run "FlowMap: Update Descriptions") to describe them. Click to open the map.`;
    } else {
      this.item.text = '$(type-hierarchy) FlowMap: up to date';
      this.item.tooltip = 'Click to open the code map.';
    }
    this.item.show();
  }

  dispose(): void {
    this.item.dispose();
  }
}

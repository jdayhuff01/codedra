// Screen 8: Routes list, a native tree view in the FlowMap sidebar. Routes grouped by feature group
// (by file until grouping has run), with step counts and a stale marker. Clicking one traces its flow.
import * as vscode from 'vscode';
import type { FeatureGroup, RouteSummary, ScreenSummary } from '../shared/protocol';

type Header = {
  type: 'header';
  key: string;
  label: string;
  description: string;
  tooltip: string;
  icon: vscode.ThemeIcon;
  routes: RouteSummary[];
  /** The Screens section (spec §4e step 11). */
  screens?: ScreenSummary[];
};
type Item = Header | { type: 'route'; route: RouteSummary; parent: string } | { type: 'screen'; screen: ScreenSummary; parent: string };

export interface RoutesData {
  routes: RouteSummary[];
  screens?: ScreenSummary[];
  groups: FeatureGroup[];
}

const SCREENS_KEY = '(screens)';

export class RoutesTreeProvider implements vscode.TreeDataProvider<Item> {
  static readonly viewId = 'flowmap.routes';
  private readonly changed = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this.changed.event;
  private headers: Header[] = [];
  private byRouteId = new Map<string, Exclude<Item, Header>>();

  constructor(private readonly load: () => RoutesData | null) {}

  refresh(): void {
    const data = this.load() ?? { routes: [], groups: [] };
    this.headers = data.groups.some((g) => g.routeCount > 0) ? byGroup(data) : byFile(data.routes);
    if (data.screens?.length) {
      this.headers.unshift({
        type: 'header',
        key: SCREENS_KEY,
        label: 'Screens',
        description: `${data.screens.length}`,
        tooltip: 'The app\'s screens. Click one to see it end to end: its components, the routes it calls and the backend behind them.',
        icon: new vscode.ThemeIcon('device-mobile'),
        routes: [],
        screens: data.screens,
      });
    }
    this.byRouteId = new Map<string, Exclude<Item, Header>>([
      ...this.headers.flatMap((h) => h.routes.map((route) => [route.id, { type: 'route' as const, route, parent: h.key }] as const)),
      ...(data.screens ?? []).map((screen) => [screen.id, { type: 'screen' as const, screen, parent: SCREENS_KEY }] as const),
    ]);
    this.changed.fire();
  }

  /** The tree item for a route or screen, so the view can reveal it when it's selected elsewhere. */
  itemFor(id: string): Item | undefined {
    return this.byRouteId.get(id);
  }

  getChildren(element?: Item): Item[] {
    if (!element) return this.headers;
    if (element.type === 'header') {
      if (element.screens) return element.screens.map((s) => this.byRouteId.get(s.id)!);
      return element.routes.map((route) => this.byRouteId.get(route.id)!);
    }
    return [];
  }

  getParent(element: Item): Item | undefined {
    return element.type === 'header' ? undefined : this.headers.find((h) => h.key === element.parent);
  }

  getTreeItem(element: Item): vscode.TreeItem {
    if (element.type === 'header') {
      const item = new vscode.TreeItem(element.label, vscode.TreeItemCollapsibleState.Expanded);
      item.id = `header:${element.key}`;
      item.description = element.description;
      item.tooltip = element.tooltip;
      item.iconPath = element.icon;
      return item;
    }
    if (element.type === 'screen') {
      const s = element.screen;
      const item = new vscode.TreeItem(s.name, vscode.TreeItemCollapsibleState.None);
      item.id = s.id;
      item.description = [
        `${s.callCount} backend ${s.callCount === 1 ? 'call' : 'calls'}`,
        s.suggested ? 'suggested' : '',
        s.stale ? 'stale' : '',
      ]
        .filter(Boolean)
        .join(' · ');
      item.iconPath = new vscode.ThemeIcon(s.stale ? 'warning' : 'window');
      item.tooltip = `${s.name}${s.filePath ? `\n${s.filePath}` : ''}\nClick to see this screen end to end on the map.`;
      item.command = { command: 'flowmap.showScreen', title: 'Show on map', arguments: [s.id] };
      item.contextValue = 'screen';
      return item;
    }
    const r = element.route;
    const item = new vscode.TreeItem(`${r.method} ${r.path}`, vscode.TreeItemCollapsibleState.None);
    item.id = r.id;
    item.description = [`${r.stepCount} ${r.stepCount === 1 ? 'step' : 'steps'}`, r.stale ? 'stale' : '', r.resolved ? '' : 'path not fully resolved']
      .filter(Boolean)
      .join(' · ');
    item.iconPath = new vscode.ThemeIcon(r.stale ? 'warning' : 'symbol-event');
    item.tooltip = `${r.method} ${r.path}${r.filePath ? `\n${r.filePath}` : ''}\nClick to trace this route on the map.`;
    item.command = { command: 'flowmap.showRoute', title: 'Show on map', arguments: [r.id] };
    item.contextValue = 'route';
    return item;
  }
}

function byGroup(data: RoutesData): Header[] {
  const headers: Header[] = data.groups
    .map((g) => ({
      type: 'header' as const,
      key: g.id,
      label: g.name,
      description: `${g.routeCount} ${g.routeCount === 1 ? 'route' : 'routes'}`,
      tooltip: g.description ?? g.name,
      icon: new vscode.ThemeIcon('symbol-namespace'),
      routes: data.routes.filter((r) => r.groupId === g.id),
    }))
    .filter((h) => h.routes.length > 0);
  const ungrouped = data.routes.filter((r) => !r.groupId || !data.groups.some((g) => g.id === r.groupId));
  if (ungrouped.length) {
    headers.push({ type: 'header', key: '(ungrouped)', label: 'Not grouped yet', description: `${ungrouped.length}`, tooltip: 'Routes added since the last grouping.', icon: new vscode.ThemeIcon('question'), routes: ungrouped });
  }
  return headers;
}

function byFile(routes: RouteSummary[]): Header[] {
  const files = new Map<string, RouteSummary[]>();
  for (const r of routes) {
    const key = r.filePath ?? '(unknown file)';
    files.set(key, [...(files.get(key) ?? []), r]);
  }
  return [...files.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([path, list]) => ({
      type: 'header',
      key: path,
      label: path.split('/').pop() ?? path,
      description: path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '',
      tooltip: path,
      icon: vscode.ThemeIcon.File,
      routes: list,
    }));
}

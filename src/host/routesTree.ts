// Screen 8: Routes list, a native tree view in the FlowMap sidebar. Routes grouped by feature group
// (by file until grouping has run), with step counts and a stale marker. Clicking one traces its flow.
import * as vscode from 'vscode';
import type { FeatureGroup, RouteSummary } from '../shared/protocol';

type Header = { type: 'header'; key: string; label: string; description: string; tooltip: string; icon: vscode.ThemeIcon; routes: RouteSummary[] };
type Item = Header | { type: 'route'; route: RouteSummary; parent: string };

export interface RoutesData {
  routes: RouteSummary[];
  groups: FeatureGroup[];
}

export class RoutesTreeProvider implements vscode.TreeDataProvider<Item> {
  static readonly viewId = 'flowmap.routes';
  private readonly changed = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this.changed.event;
  private headers: Header[] = [];
  private byRouteId = new Map<string, Extract<Item, { type: 'route' }>>();

  constructor(private readonly load: () => RoutesData | null) {}

  refresh(): void {
    const data = this.load() ?? { routes: [], groups: [] };
    this.headers = data.groups.some((g) => g.routeCount > 0) ? byGroup(data) : byFile(data.routes);
    this.byRouteId = new Map(this.headers.flatMap((h) => h.routes.map((route) => [route.id, { type: 'route' as const, route, parent: h.key }])));
    this.changed.fire();
  }

  /** The tree item for a route, so the view can reveal it when the route is selected elsewhere. */
  itemFor(routeId: string): Item | undefined {
    return this.byRouteId.get(routeId);
  }

  getChildren(element?: Item): Item[] {
    if (!element) return this.headers;
    if (element.type === 'header') return element.routes.map((route) => this.byRouteId.get(route.id)!);
    return [];
  }

  getParent(element: Item): Item | undefined {
    return element.type === 'route' ? this.headers.find((h) => h.key === element.parent) : undefined;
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

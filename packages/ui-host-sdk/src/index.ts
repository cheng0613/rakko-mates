export interface ModuleRouteSpec {
  path: string;
  title: string;
}

export interface ModuleUiManifest {
  moduleId: string;
  routes: ModuleRouteSpec[];
}

export interface HostShellBridge {
  navigate(path: string): void;
  getTheme(): 'light' | 'dark';
}

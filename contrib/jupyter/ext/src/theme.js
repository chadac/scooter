import { PageConfig } from '@jupyterlab/coreutils';

const LAB_THEME = { light: 'JupyterLab Light', dark: 'JupyterLab Dark' };

/** Lab's variables, each from a Scooter token. */
const VARS = {
  'layout-color0': 'card',
  'layout-color1': 'background',
  'layout-color2': 'secondary',
  'layout-color3': 'border',
  'layout-color4': 'muted-foreground',
  'inverse-layout-color0': 'foreground',
  'inverse-layout-color1': 'foreground',
  'ui-font-color0': 'foreground',
  'ui-font-color1': 'foreground',
  'ui-font-color2': 'muted-foreground',
  'ui-font-color3': 'muted-foreground',
  'content-font-color0': 'foreground',
  'content-font-color1': 'foreground',
  'content-font-color2': 'muted-foreground',
  'content-font-color3': 'muted-foreground',
  'border-color0': 'border',
  'border-color1': 'border',
  'border-color2': 'border',
  'border-color3': 'border',
  'brand-color0': 'brand',
  'brand-color1': 'brand',
  'brand-color2': 'brand',
  'accent-color1': 'brand',
  'error-color1': 'destructive',
  'warn-color1': 'warning',
  'success-color1': 'success',
  'cell-editor-background': 'secondary',
  'cell-editor-border-color': 'border',
  'editor-selected-background': 'accent',
  'editor-selected-focused-background': 'accent'
};

/** `<prefix>/jupyter/` → `<prefix>/_scooter/theme.json` */
function themeUrl() {
  const base = new URL(PageConfig.getBaseUrl(), location.href).pathname;
  return base.replace(/\/+$/, '').replace(/\/[^/]*$/, '') + '/_scooter/theme.json';
}

/** Lab's light/dark theme and colours follow the viewer's Scooter theme. */
const themePlugin = {
  id: 'scooter-jupyter-chat:theme',
  description: "Follows the viewer's Scooter theme.",
  autoStart: true,
  activate: (app) => {
    const media = matchMedia('(prefers-color-scheme: dark)');
    let theme = null;

    const apply = () => {
      if (!theme) return;
      const os = media.matches ? 'dark' : 'light';
      const want = theme.fixed || (theme.mode === 'system' ? os : theme.mode);
      const a = theme.variants[want] ? want : theme.fixed || os;
      const tokens = theme.variants[a] || {};
      const root = document.documentElement.style;
      for (const [v, t] of Object.entries(VARS)) if (tokens[t]) root.setProperty(`--jp-${v}`, tokens[t]);
      void app.commands.execute('apputils:change-theme', { theme: LAB_THEME[a] });
    };

    const load = () =>
      fetch(themeUrl(), { cache: 'no-cache' })
        .then((r) => (r.ok ? r.json() : null))
        .then((j) => {
          if (j) {
            theme = j;
            apply();
          }
        })
        .catch(() => {});

    media.addEventListener('change', apply);
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') void load();
    });
    // The theme manager answers change-theme only once Lab is restored.
    void app.restored.then(load);
  }
};

export default themePlugin;

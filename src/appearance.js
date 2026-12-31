(() => {
  'use strict';
  const root = document.documentElement;
  const storageKey = 'ppt-capture-theme';
  const system = matchMedia('(prefers-color-scheme: dark)');
  let preference = null;
  try {
    const saved = localStorage.getItem(storageKey);
    if (saved === 'light' || saved === 'dark') preference = saved;
  } catch (_) { /* A blocked store still allows a theme for this page. */ }

  function apply(theme) {
    root.dataset.theme = theme;
    const button = document.getElementById('theme-toggle');
    if (button) {
      button.setAttribute('aria-checked', String(theme === 'dark'));
      button.title = theme === 'dark' ? '切换浅色模式' : '切换深色模式';
    }
  }
  apply(preference || (system.matches ? 'dark' : 'light'));
  system.addEventListener('change', event => {
    if (!preference) apply(event.matches ? 'dark' : 'light');
  });

  document.addEventListener('DOMContentLoaded', () => {
    apply(root.dataset.theme);
    document.getElementById('theme-toggle').addEventListener('click', event => {
      preference = root.dataset.theme === 'dark' ? 'light' : 'dark';
      apply(preference);
      try { localStorage.setItem(storageKey, preference); }
      catch (_) { event.currentTarget.title += '（仅本次生效）'; }
    });

    // The overflow menu keeps updates, terms, and display controls out of the main flow.
    const menuButton = document.getElementById('more-menu-toggle');
    const menu = document.getElementById('header-menu');
    const menuItems = () => [...menu.querySelectorAll('button:not(:disabled)')];
    const closeMenu = (restoreFocus = false) => {
      if (!menu || menu.hidden) return;
      menu.hidden = true;
      menuButton.setAttribute('aria-expanded', 'false');
      if (restoreFocus) menuButton.focus();
    };
    if (menuButton && menu) {
      menuButton.addEventListener('click', () => {
        const opening = menu.hidden;
        menu.hidden = !opening;
        menuButton.setAttribute('aria-expanded', String(opening));
        if (opening) menuItems()[0]?.focus();
      });
      menu.addEventListener('click', event => {
        if (event.target.closest('button')) closeMenu();
      });
      menu.addEventListener('keydown', event => {
        const items = menuItems(), index = items.indexOf(document.activeElement);
        let next;
        if (event.key === 'ArrowDown') next = (index + 1) % items.length;
        if (event.key === 'ArrowUp') next = (index - 1 + items.length) % items.length;
        if (event.key === 'Home') next = 0;
        if (event.key === 'End') next = items.length - 1;
        if (next === undefined || !items.length) return;
        event.preventDefault(); items[next].focus();
      });
      document.addEventListener('click', event => {
        if (!menu.hidden && !menu.contains(event.target) && !menuButton.contains(event.target)) closeMenu();
      });
      document.addEventListener('keydown', event => {
        if (event.key === 'Escape' && !menu.hidden) {
          event.preventDefault(); event.stopPropagation(); closeMenu(true);
        }
      }, true);
    }

    // Capture also receives scroll events from independently scrolling panels.
    const timers = new Map();
    document.addEventListener('scroll', event => {
      const target = event.target === document ? root : event.target;
      if (!(target instanceof Element)) return;
      target.classList.add('is-scrolling');
      clearTimeout(timers.get(target));
      timers.set(target, setTimeout(() => {
        target.classList.remove('is-scrolling');
        timers.delete(target);
      }, 800));
    }, {capture: true, passive: true});
    window.addEventListener('pagehide', () => {
      for (const [target, timer] of timers) {
        clearTimeout(timer);
        target.classList.remove('is-scrolling');
      }
      timers.clear();
    });
  }, {once: true});
})();

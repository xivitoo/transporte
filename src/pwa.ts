import { registerSW } from 'virtual:pwa-register';

interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed'; platform: string }>;
}

export function initServiceWorker() {
  if ('caches' in window) {
    void caches.delete('cartodb-basemaps-tiles');
  }
  registerSW({
    immediate: true,
    onOfflineReady() {
      // Cache lista para uso sin conexión
    },
  });
}

function setFlexVisible(el: HTMLElement, visible: boolean) {
  el.classList.toggle('hidden', !visible);
  el.classList.toggle('flex', visible);
}

export function initPWAInstall(
  installBtns: HTMLButtonElement | HTMLButtonElement[],
  iosModal: HTMLElement,
  closeIosBtn: HTMLButtonElement
) {
  const buttons = Array.isArray(installBtns) ? installBtns : [installBtns];
  let deferredPrompt: BeforeInstallPromptEvent | null = null;

  const isStandalone =
    window.matchMedia('(display-mode: standalone)').matches ||
    (window.navigator as unknown as { standalone?: boolean }).standalone === true;

  if (isStandalone) {
    buttons.forEach((btn) => setFlexVisible(btn, false));
    return;
  }

  const ua = window.navigator.userAgent.toLowerCase();
  const isIOS = /iphone|ipad|ipod/.test(ua);

  const updateVisibility = () => {
    const show = Boolean(deferredPrompt) || isIOS;
    const title = deferredPrompt ? 'Instalar app' : 'Instalar en iOS';
    buttons.forEach((btn) => {
      setFlexVisible(btn, show);
      if (show) {
        btn.title = title;
        btn.setAttribute('aria-label', title);
      }
    });
  };

  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    deferredPrompt = e as BeforeInstallPromptEvent;
    updateVisibility();
  });

  window.addEventListener('appinstalled', () => {
    deferredPrompt = null;
    buttons.forEach((btn) => setFlexVisible(btn, false));
  });

  buttons.forEach((btn) => {
    btn.addEventListener('click', async () => {
      if (deferredPrompt) {
        await deferredPrompt.prompt();
        const { outcome } = await deferredPrompt.userChoice;
        if (outcome === 'accepted') {
          deferredPrompt = null;
          buttons.forEach((b) => setFlexVisible(b, false));
        }
      } else if (isIOS) {
        iosModal.classList.remove('hidden');
      }
    });
  });

  closeIosBtn.addEventListener('click', () => {
    iosModal.classList.add('hidden');
  });

  iosModal.addEventListener('click', (e) => {
    if (e.target === iosModal) {
      iosModal.classList.add('hidden');
    }
  });

  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !iosModal.classList.contains('hidden')) {
      iosModal.classList.add('hidden');
    }
  });

  updateVisibility();
}

export function initOnlineStatus(bannerEl: HTMLElement): { setApiOffline: (offline: boolean) => void } {
  const textEl = bannerEl.querySelector('#offline-banner-text');
  let apiOffline = false;

  const sync = () => {
    const netOffline = !navigator.onLine;
    const show = netOffline || apiOffline;
    bannerEl.classList.toggle('hidden', !show);
    if (textEl) {
      textEl.textContent = netOffline
        ? 'Offline · Sin conexión'
        : 'Offline · Servicio no disponible';
    }
  };

  window.addEventListener('online', () => {
    apiOffline = false;
    sync();
  });
  window.addEventListener('offline', sync);
  sync();

  return {
    setApiOffline(offline: boolean) {
      if (apiOffline === offline) return;
      apiOffline = offline;
      sync();
    },
  };
}

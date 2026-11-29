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

export function initPWAInstall(installBtn: HTMLButtonElement, iosModal: HTMLElement, closeIosBtn: HTMLButtonElement) {
  let deferredPrompt: BeforeInstallPromptEvent | null = null;

  const isStandalone =
    window.matchMedia('(display-mode: standalone)').matches ||
    (window.navigator as unknown as { standalone?: boolean }).standalone === true;

  if (isStandalone) {
    setFlexVisible(installBtn, false);
    return;
  }

  const ua = window.navigator.userAgent.toLowerCase();
  const isIOS = /iphone|ipad|ipod/.test(ua);

  const updateVisibility = () => {
    if (deferredPrompt) {
      setFlexVisible(installBtn, true);
      installBtn.title = 'Instalar app';
      installBtn.setAttribute('aria-label', 'Instalar app');
    } else if (isIOS) {
      setFlexVisible(installBtn, true);
      installBtn.title = 'Instalar en iOS';
      installBtn.setAttribute('aria-label', 'Instalar en iOS');
    } else {
      setFlexVisible(installBtn, false);
    }
  };

  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    deferredPrompt = e as BeforeInstallPromptEvent;
    updateVisibility();
  });

  window.addEventListener('appinstalled', () => {
    deferredPrompt = null;
    setFlexVisible(installBtn, false);
  });

  installBtn.addEventListener('click', async () => {
    if (deferredPrompt) {
      await deferredPrompt.prompt();
      const { outcome } = await deferredPrompt.userChoice;
      if (outcome === 'accepted') {
        deferredPrompt = null;
        setFlexVisible(installBtn, false);
      }
    } else if (isIOS) {
      iosModal.classList.remove('hidden');
    }
  });

  closeIosBtn.addEventListener('click', () => {
    iosModal.classList.add('hidden');
  });

  iosModal.addEventListener('click', (e) => {
    if (e.target === iosModal) {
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

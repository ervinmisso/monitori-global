/**
 * MissoTech (MT-WM-027): in-app webcam viewer.
 *
 * Clicking a webcam on the map opens this modal instead of sending the user to
 * windy.com. It shows the latest still at once and then loads Windy's own
 * embed player (the iframe host webcams.windy.com is already allowed by the
 * CSP frame-src). Windy's Webcams API terms require every image to link to the
 * Windy webcam page or timelapse player, so a small "Burimi: Windy.com" credit
 * link stays in the footer — that is the only outbound link.
 */
import { fetchWebcamImage } from '@/services/webcams';
import { mountWebcamPinButton } from '@/services/webcams/pinned-store';

export interface WebcamViewerTarget {
  webcamId: string;
  title?: string;
  country?: string;
  category?: string;
  lat: number;
  lng: number;
}

const ROOT_CLASS = 'mt-webcam-viewer';
const ALLOWED_PLAYER_HOSTS = new Set(['webcams.windy.com']);
const ALLOWED_IMAGE_HOST_SUFFIX = '.windy.com';

let activeClose: (() => void) | null = null;

function safeUrl(raw: string | undefined | null, check: (u: URL) => boolean): string | null {
  if (!raw) return null;
  try {
    const u = new URL(raw);
    if (u.protocol !== 'https:') return null;
    return check(u) ? u.href : null;
  } catch {
    return null;
  }
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

export function closeWebcamViewer(): void {
  activeClose?.();
}

export function openWebcamViewer(target: WebcamViewerTarget): void {
  if (typeof document === 'undefined' || !target?.webcamId) return;
  closeWebcamViewer();

  const backdrop = el('div', ROOT_CLASS);
  backdrop.setAttribute('role', 'dialog');
  backdrop.setAttribute('aria-modal', 'true');

  const box = el('div', `${ROOT_CLASS}__box`);
  const header = el('div', `${ROOT_CLASS}__header`);
  const titles = el('div', `${ROOT_CLASS}__titles`);
  const titleEl = el('div', `${ROOT_CLASS}__title`, `\u{1F4F7} ${target.title || target.webcamId}`);
  const metaEl = el('div', `${ROOT_CLASS}__meta`, [target.country, target.category].filter(Boolean).join(' \u00B7 '));
  titles.append(titleEl, metaEl);
  const closeBtn = el('button', `${ROOT_CLASS}__close`, '\u2715');
  closeBtn.type = 'button';
  closeBtn.title = 'Mbyll';
  closeBtn.setAttribute('aria-label', 'Mbyll');
  header.append(titles, closeBtn);

  const stage = el('div', `${ROOT_CLASS}__stage`);
  const status = el('div', `${ROOT_CLASS}__status`, 'Duke ngarkuar kamerën…');
  stage.appendChild(status);

  const footer = el('div', `${ROOT_CLASS}__footer`);
  const credit = el('a', `${ROOT_CLASS}__credit`, 'Burimi: Windy.com');
  credit.href = `https://www.windy.com/webcams/${encodeURIComponent(target.webcamId)}`;
  credit.target = '_blank';
  credit.rel = 'noopener noreferrer';
  const updated = el('span', `${ROOT_CLASS}__updated`);
  footer.append(credit, updated);

  box.append(header, stage, footer);
  backdrop.appendChild(box);

  const onKey = (e: KeyboardEvent) => {
    if (e.key === 'Escape') close();
  };
  const close = () => {
    document.removeEventListener('keydown', onKey);
    stage.querySelectorAll('iframe').forEach((f) => { f.src = 'about:blank'; });
    backdrop.remove();
    if (activeClose === close) activeClose = null;
  };
  activeClose = close;

  closeBtn.addEventListener('click', close);
  backdrop.addEventListener('click', (e) => {
    if (e.target === backdrop) close();
  });
  document.addEventListener('keydown', onKey);
  document.body.appendChild(backdrop);
  closeBtn.focus({ preventScroll: true });

  void (async () => {
    try {
      const img = await fetchWebcamImage(target.webcamId);
      if (!backdrop.isConnected) return;

      const detail = safeUrl(img.windyUrl, (u) => u.hostname === 'www.windy.com' || u.hostname === 'windy.com');
      if (detail) credit.href = detail;
      if (!target.title && img.title) titleEl.textContent = `\u{1F4F7} ${img.title}`;
      if (img.lastUpdated) {
        const d = new Date(img.lastUpdated);
        if (!Number.isNaN(d.getTime())) updated.textContent = `Përditësuar: ${d.toLocaleString()}`;
      }

      const still = safeUrl(img.thumbnailUrl, (u) => u.hostname.endsWith(ALLOWED_IMAGE_HOST_SUFFIX));
      const player = safeUrl(img.playerUrl, (u) => ALLOWED_PLAYER_HOSTS.has(u.hostname));

      stage.replaceChildren();
      if (still) {
        const image = el('img', `${ROOT_CLASS}__still`);
        image.src = still;
        image.alt = target.title || 'Webcam';
        image.referrerPolicy = 'no-referrer';
        image.decoding = 'async';
        stage.appendChild(image);
      }
      if (player) {
        const frame = el('iframe', `${ROOT_CLASS}__player`);
        frame.src = player;
        frame.title = target.title || target.webcamId;
        frame.setAttribute('sandbox', 'allow-scripts allow-same-origin allow-popups');
        frame.allow = 'autoplay; encrypted-media; fullscreen';
        frame.allowFullscreen = true;
        frame.referrerPolicy = 'no-referrer';
        frame.addEventListener('load', () => {
          if (frame.src !== 'about:blank') stage.classList.add(`${ROOT_CLASS}__stage--playing`);
        });
        stage.appendChild(frame);
      }
      if (!still && !player) {
        stage.appendChild(el('div', `${ROOT_CLASS}__status`, 'Kjo kamerë nuk ka pamje të disponueshme tani.'));
      }

      try {
        const pin = mountWebcamPinButton(() => ({
          webcamId: target.webcamId,
          title: target.title || img.title || '',
          lat: target.lat,
          lng: target.lng,
          category: target.category || 'other',
          country: target.country || '',
          playerUrl: player || '',
        }));
        pin.classList.add(`${ROOT_CLASS}__pin`);
        footer.appendChild(pin);
      } catch (pinErr) {
        console.warn('[webcam-viewer] pin button failed:', pinErr);
      }
    } catch (err) {
      console.warn('[webcam-viewer] load failed:', err);
      if (backdrop.isConnected) {
        stage.replaceChildren(el('div', `${ROOT_CLASS}__status`, 'Kamera nuk u ngarkua. Provo përsëri pas pak.'));
      }
    }
  })();
}

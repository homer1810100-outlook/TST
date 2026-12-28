'use strict';
/* ═══════════════════════════════════════════════════════════════
   MAIL FRAME — shared safe rendering of HTML mail bodies.
   Extracted from NexusMail.js (ADR-08, task P5) so that NexusMail
   and EmailBoard share a single implementation. Behaviour is
   unchanged:
     1) DOMPurify sanitizes the markup;
     2) the message is rendered inside a <iframe sandbox> (no
        allow-scripts) with a restrictive CSP — scripts never run,
        remote images/fonts are blocked until the user allows them;
     3) message styles cannot affect the application UI.
   Public surface: window.MailFrame = {
       loadPurify, MAIL_PURIFY_CFG, mailFrameDoc, mountMailFrame
   }.
   ═══════════════════════════════════════════════════════════════ */

(function () {

  /* ── Local helpers (MailFrame must not depend on NexusMail.js) ── */
  const q = (s, el) => (el || document).querySelector(s);
  const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, m => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[m]
  ));
  // Text out of HTML without executing it: DOMParser does not run handlers and does not
  // fetch resources (unlike div.innerHTML = h, where <img onerror> fires and images load).
  const stripHtml = h => {
    if (!h) return '';
    const doc = new DOMParser().parseFromString(String(h), 'text/html');
    doc.querySelectorAll('script,style,head,template,noscript').forEach(n => n.remove());
    doc.querySelectorAll('br').forEach(n => n.replaceWith('\n'));
    doc.querySelectorAll('p,div,li,tr,blockquote,h1,h2,h3,h4,h5,h6').forEach(n => n.append('\n'));
    return doc.body ? (doc.body.textContent || '') : '';
  };

  /* ── DOMPurify loader ─────────────────────────────────────────── */
  const _purifyUrl = (() => {
    const s = document.currentScript && document.currentScript.src;
    return s
      ? s.replace(/library\/MailFrame\/MailFrame\.js.*$/, 'library/DOMPurify/purify.min.js')
      : '/static/library/DOMPurify/purify.min.js';
  })();
  let _purifyPromise = null;
  let _purifyInst = null;
  let _cidMap = {};   // content-id (lowercase) -> attachment URL of the current message; filled in mountMailFrame
  // Attachment URLs are built through a provider so the desktop agent (P3) can point them
  // at its own origin with a ?token= query. Default behaviour is unchanged: the server route.
  let _attUrlFn = null;    // (att) => string  — full URL of one attachment
  let _attCspBase = null;  // CSP img-src source that covers the URLs returned above

  /** Overrides how attachment URLs are built. Pass null to restore the default. */
  function setAttachmentProvider(provider) {
    if (provider && typeof provider.url === 'function') {
      _attUrlFn    = provider.url;
      _attCspBase  = provider.cspBase || null;
    } else {
      _attUrlFn = null;
      _attCspBase = null;
    }
  }
  const _attCsp = () => _attCspBase || (location.origin + '/Mail/attachment/');
  function _attUrl(att) {
    if (_attUrlFn) { try { const u = _attUrlFn(att); if (u) return u; } catch (e) { /* fall back to default */ } }
    return location.origin + '/Mail/attachment/' + att.id;
  }

  function loadPurify() {
    if (_purifyInst) return Promise.resolve(_purifyInst);
    const make = () => {
      const inst = window.DOMPurify(window);   // separate instance so we don't touch foreign hooks
      inst.addHook('afterSanitizeAttributes', node => {
        if (node.tagName === 'A') {
          node.setAttribute('target', '_blank');
          node.setAttribute('rel', 'noopener noreferrer');
        }
        if (node.tagName === 'IMG') {
          const m = /^\s*cid:(.+)$/i.exec(node.getAttribute('src') || '');
          if (m) {
            let key = m[1].trim();
            try { key = decodeURIComponent(key); } catch (e) { /* keep as is */ }
            const url = _cidMap[key.replace(/^<|>$/g, '').toLowerCase()];
            if (url) node.setAttribute('src', url);   // URL built by us from the attachment id, not from the message
            else node.removeAttribute('src');
          }
        }
      });
      _purifyInst = inst;
      return inst;
    };
    if (window.DOMPurify) return Promise.resolve(make());
    if (!_purifyPromise) {
      _purifyPromise = new Promise((resolve, reject) => {
        const s = document.createElement('script');
        s.src = _purifyUrl;
        s.onload  = () => window.DOMPurify ? resolve(make()) : reject(new Error('DOMPurify not found'));
        s.onerror = () => reject(new Error('DOMPurify load failed: ' + _purifyUrl));
        document.head.appendChild(s);
      }).catch(e => { _purifyPromise = null; throw e; });
    }
    return _purifyPromise;
  }

  const MAIL_PURIFY_CFG = {
    FORCE_BODY: true,        // do not drop <style> at the start of a message
    ALLOW_DATA_ATTR: false,
    FORBID_TAGS: ['form', 'input', 'button', 'textarea', 'select', 'option', 'base', 'meta', 'link',
                  'iframe', 'frame', 'frameset', 'object', 'embed', 'applet', 'svg', 'math']
  };
  const MAIL_REMOTE_RE = /(?:\bsrc|\bbackground|\bsrcset)\s*=\s*["']?\s*(?:https?:)?\/\/|url\(\s*["']?\s*(?:https?:)?\/\//i;

  // 1×1 прозрачный GIF — заглушка вместо заблокированной внешней картинки.
  const _BLANK_PX = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';

  /** Внешний ли это ресурс (http/https/protocol-relative). Свои вложения агента — не внешние. */
  function _isRemoteUrl(u) {
    u = String(u == null ? '' : u).trim();
    if (!/^(?:https?:)?\/\//i.test(u)) return false;
    const strip = s => s.replace(/^https?:/i, '');
    return strip(u).indexOf(strip(_attCsp())) !== 0;
  }

  /** Гасит внешние ссылки в CSS: url(https://…) → url(). */
  const _stripCssRemote = css => String(css || '').replace(
    /url\(\s*(['"]?)([^'")]+)\1\s*\)/gi,
    (m, _q, url) => (_isRemoteUrl(url) ? 'url()' : m)
  );

  /** Готовит разметку для srcdoc перед вставкой:
      - вырезает скрипты и on*-обработчики (кадр — sandbox без allow-scripts,
        иначе браузер пишет «Blocked script execution» на каждый рендер);
      - при blockRemote гасит ссылки на внешние картинки, чтобы браузер их не
        пытался грузить (иначе CSP-нарушение и Tracking Prevention в консоли).
      DOMParser не исполняет разметку и не грузит ресурсы. */
  function prepareFrameHtml(html, blockRemote) {
    const doc = new DOMParser().parseFromString(String(html || ''), 'text/html');
    doc.querySelectorAll('script, noscript, template').forEach(n => n.remove());
    doc.querySelectorAll('*').forEach(el => {
      for (const attr of Array.from(el.attributes)) {
        const name = attr.name.toLowerCase();
        if (name.startsWith('on')) { el.removeAttribute(attr.name); continue; }
        if ((name === 'href' || name === 'src') && /^\s*javascript:/i.test(attr.value)) el.removeAttribute(attr.name);
      }
    });
    if (blockRemote) {
      doc.querySelectorAll('img').forEach(img => {
        if (_isRemoteUrl(img.getAttribute('src')))     img.setAttribute('src', _BLANK_PX);
        if (_isRemoteUrl(img.getAttribute('srcset')))  img.removeAttribute('srcset');
      });
      doc.querySelectorAll('source[srcset]').forEach(s => {
        if (_isRemoteUrl(s.getAttribute('srcset'))) s.removeAttribute('srcset');
      });
      doc.querySelectorAll('[background]').forEach(el => {
        if (_isRemoteUrl(el.getAttribute('background'))) el.removeAttribute('background');
      });
      doc.querySelectorAll('[style]').forEach(el => {
        const css = el.getAttribute('style') || '';
        if (!/(?:https?:)?\/\//i.test(css)) return;
        const cleanCss = _stripCssRemote(css);
        if (cleanCss) el.setAttribute('style', cleanCss); else el.removeAttribute('style');
      });
      doc.querySelectorAll('style').forEach(s => { s.textContent = _stripCssRemote(s.textContent); });
    }
    return doc.body ? doc.body.innerHTML : String(html || '');
  }

  function mailFrameDoc(clean, allowImages) {
    // Own attachments (cid images) are always allowed, but only via /Mail/attachment/ —
    // so a message cannot hit other application GET URLs through <img>.
    const own = _attCsp();
    const img = allowImages ? 'img-src data: ' + own + ' http: https:' : 'img-src data: ' + own;
    return '<!DOCTYPE html><html><head><meta charset="utf-8">'
      + '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; ' + img + '; style-src \'unsafe-inline\'; font-src data:">'
      + '<meta name="referrer" content="no-referrer"><base target="_blank">'
      + '<style>html{overflow-x:auto}body{margin:0;padding:14px 16px;font:13px/1.55 system-ui,Arial,sans-serif;'
      + 'color:#222;background:#fff;overflow-wrap:anywhere}img{max-width:100%;height:auto}pre{white-space:pre-wrap}'
      + 'a{color:#1a6dcc}blockquote{margin:0 0 0 4px;padding-left:10px;border-left:3px solid #ccc;color:#555}</style>'
      + '</head><body>' + clean + '</body></html>';
  }

  function mountMailFrame(msg, box) {
    const fr = q('#rd-frame', box);
    if (!fr) return;

    const fit = () => {
      try {
        const d = fr.contentDocument;
        if (d && d.documentElement) fr.style.height = Math.max(120, d.documentElement.scrollHeight + 2) + 'px';
      } catch (e) { /* sandbox without allow-same-origin — keep min-height */ }
    };
    fr.addEventListener('load', () => {
      fit();
      try { if (window.ResizeObserver) new ResizeObserver(fit).observe(fr.contentDocument.documentElement); } catch (e) {}
    });

    loadPurify().then(inst => {
      if (!fr.isConnected) return;                       // the panel has been re-rendered
      _cidMap = {};
      (msg.att || []).forEach(a => {
        if (a.cid && a.id) _cidMap[String(a.cid).toLowerCase()] = _attUrl(a);
      });
      const clean = inst.sanitize(String(msg.body || ''), MAIL_PURIFY_CFG);
      // our own attachment URLs do not count as "remote images"
      const hasRemote = MAIL_REMOTE_RE.test(clean.split(_attCsp()).join('#'));
      fr.srcdoc = mailFrameDoc(prepareFrameHtml(clean, !msg._showImages), !!msg._showImages);

      if (hasRemote && !msg._showImages) {
        const bar = document.createElement('div');
        bar.className = 'rd-imgbar';
        bar.innerHTML = '<span>Remote images are blocked to protect your privacy.</span>'
          + '<button type="button" class="rd-imgbar-btn">Show images</button>';
        fr.parentNode.insertBefore(bar, fr);
        q('.rd-imgbar-btn', bar).addEventListener('click', () => {
          msg._showImages = true;
          bar.remove();
          fr.srcdoc = mailFrameDoc(prepareFrameHtml(clean, false), true);
        });
      }
    }).catch(e => {
      console.error('[MailFrame] sanitizer unavailable, showing text only:', e);
      if (!fr.isConnected) return;
      const p = document.createElement('div');
      p.className = 'rd-body-text';
      p.innerHTML = '<p>' + esc(stripHtml(msg.body || '')).replace(/\n{2,}/g, '</p><p>').replace(/\n/g, '<br>') + '</p>';
      fr.replaceWith(p);
    });
  }

  window.MailFrame = { loadPurify, MAIL_PURIFY_CFG, mailFrameDoc, mountMailFrame, setAttachmentProvider };

})();

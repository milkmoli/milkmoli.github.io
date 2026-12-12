/* tjm 图片解密（浏览器端）
 * 与 _tools/tjm/cli.js 的格式一致：TJM1 + iter(4) + salt(16) + nonce(12) + AES-GCM(密文+tag)
 */
(function () {
  'use strict';
  var MAGIC = [0x54, 0x4a, 0x4d, 0x31];
  var VERIFY_SALT = new TextEncoder().encode('tjm-verify');
  var VERIFY_ITER = 150000;
  var keyCache = new Map();
  var STORE_KEY = 'tjm-pass';

  function enc(s) { return new TextEncoder().encode(s); }
  function toB64(buf) { var s = ''; var b = new Uint8Array(buf); for (var i = 0; i < b.length; i++) s += String.fromCharCode(b[i]); return btoa(s); }
  function fromB64(b64) { var s = atob(b64); var b = new Uint8Array(s.length); for (var i = 0; i < s.length; i++) b[i] = s.charCodeAt(i); return b; }
  function concat(a, b) { var c = new Uint8Array(a.length + b.length); c.set(a, 0); c.set(b, a.length); return c; }

  function guessMime(src) {
    var m = /\.(png|jpe?g|gif|webp|avif|bmp)\.tjm(\?|$)/i.exec(src);
    if (!m) return 'application/octet-stream';
    var ext = m[1].toLowerCase();
    if (ext === 'jpg' || ext === 'jpeg') return 'image/jpeg';
    return 'image/' + ext;
  }

  function deriveKey(password, salt, iterations) {
    var cacheKey = password + '|' + toB64(salt) + '|' + iterations;
    if (keyCache.has(cacheKey)) return keyCache.get(cacheKey);
    var p = crypto.subtle.importKey('raw', enc(password), 'PBKDF2', false, ['deriveKey'])
      .then(function (base) {
        return crypto.subtle.deriveKey(
          { name: 'PBKDF2', salt: salt, iterations: iterations, hash: 'SHA-256' },
          base, { name: 'AES-GCM', length: 256 }, false, ['decrypt']);
      });
    keyCache.set(cacheKey, p);
    return p;
  }

  function verifyPassword(password, verifyB64) {
    if (!verifyB64) return Promise.resolve(true);
    return crypto.subtle.importKey('raw', enc(password), 'PBKDF2', false, ['deriveBits'])
      .then(function (base) {
        return crypto.subtle.deriveBits({ name: 'PBKDF2', salt: VERIFY_SALT, iterations: VERIFY_ITER, hash: 'SHA-256' }, base, 256);
      })
      .then(function (bits) { return toB64(bits) === verifyB64; });
  }

  function decryptImage(img, password) {
    var src = img.getAttribute('data-tjm-src');
    return fetch(src, { cache: 'force-cache', credentials: 'omit' })
      .then(function (res) {
        if (!res.ok) throw new Error('下载失败（HTTP ' + res.status + '）');
        return res.arrayBuffer();
      })
      .then(function (ab) {
        var buf = new Uint8Array(ab);
        if (buf.length < 52) throw new Error('文件不完整');
        for (var i = 0; i < 4; i++) if (buf[i] !== MAGIC[i]) throw new Error('不是 tjm 文件');
        var iter = new DataView(buf.buffer).getUint32(4, false);
        var salt = buf.slice(8, 24);
        var nonce = buf.slice(24, 36);
        var data = buf.slice(36, buf.length - 16);
        var tag = buf.slice(buf.length - 16);
        return deriveKey(password, salt, iter).then(function (key) {
          return crypto.subtle.decrypt({ name: 'AES-GCM', iv: nonce, tagLength: 128 }, key, concat(data, tag));
        });
      })
      .then(function (plain) {
        var blob = new Blob([plain], { type: guessMime(src) });
        img.src = URL.createObjectURL(blob);
        img.classList.add('tjm-ready');
      });
  }

  function setMsg(lock, text, kind) {
    var el = lock.querySelector('.tjm-msg');
    if (!el) return;
    el.textContent = text || '';
    el.className = 'tjm-msg' + (kind ? ' ' + kind : '');
  }

  function unlock(lock, password) {
    var imgs = [].slice.call(document.querySelectorAll('img[data-tjm-src]'));
    var btn = lock.querySelector('.tjm-unlock');
    var input = lock.querySelector('.tjm-pass');
    if (!imgs.length) return Promise.resolve();
    if (btn) { btn.disabled = true; btn.textContent = '解密中…'; }
    setMsg(lock, '正在校验密码…');
    return verifyPassword(password, lock.getAttribute('data-tjm-verify') || '')
      .then(function (ok) {
        if (!ok) throw new Error('密码不对');
        var done = 0;
        return imgs.reduce(function (chain, img) {
          return chain.then(function () {
            return decryptImage(img, password).then(function () {
              done++;
              setMsg(lock, '解密中 ' + done + '/' + imgs.length + '…');
            });
          });
        }, Promise.resolve()).then(function () {
          try { sessionStorage.setItem(STORE_KEY, password); } catch (e) {}
          setMsg(lock, '已解锁 ' + imgs.length + ' 张图片', 'ok');
          if (btn) btn.textContent = '已解锁';
        });
      })
      .catch(function (e) {
        setMsg(lock, e.message || '解密失败', 'err');
        if (btn) { btn.disabled = false; btn.textContent = '解锁图片'; }
        throw e;
      })
      .finally(function () {
        if (btn && btn.textContent === '解密中…') { btn.disabled = false; btn.textContent = '解锁图片'; }
      });
  }

  function init() {
    var lock = document.querySelector('.tjm-lock');
    var imgs = document.querySelectorAll('img[data-tjm-src]');
    if (!lock || !imgs.length) return;
    if (lock.__tjmReady) return;   // 防止 MutationObserver 反复重入、把提示信息重置
    lock.__tjmReady = true;

    var btn = lock.querySelector('.tjm-unlock');
    var input = lock.querySelector('.tjm-pass');
    if (btn && !btn.__tjmBound) {
      btn.__tjmBound = true;
      btn.addEventListener('click', function () {
        unlock(lock, (input && input.value) || '').catch(function () {});
      });
      if (input) input.addEventListener('keydown', function (e) {
        if (e.key === 'Enter') { e.preventDefault(); unlock(lock, input.value).catch(function () {}); }
      });
    }

    var saved = '';
    try { saved = sessionStorage.getItem(STORE_KEY) || ''; } catch (e) {}
    if (saved) {
      unlock(lock, saved).catch(function () {
        try { sessionStorage.removeItem(STORE_KEY); } catch (e) {}
      });
    } else if (!lock.querySelector('.tjm-msg').textContent) {
      setMsg(lock, '输入密码后解锁本文图片');
    }
  }

  var timer = null;
  function schedule() {
    clearTimeout(timer);
    timer = setTimeout(init, 120);
  }

  ['swup:page:view', 'swup:content:replace', 'swup:visit:end', 'pjax:complete'].forEach(function (ev) {
    document.addEventListener(ev, schedule);
  });
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', schedule);
  else schedule();
  window.addEventListener('load', schedule);

  var observer = null;
  if (window.MutationObserver) {
    observer = new MutationObserver(schedule);
    observer.observe(document.documentElement, { childList: true, subtree: true });
  }
})();

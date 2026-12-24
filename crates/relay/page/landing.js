/* The landing page's two extras: the download button names the visitor's system, and "Copy link"
   sends this page to a computer. The page reads without them. No DOM required, so `node --test`
   can load it. */
(function (g) {
  /* What to offer this browser. `file` is a release's file, or null for the list of them all. */
  function downloadFor({ ua, touchPoints }) {
    const get = (system, file) => ({ label: `Download for ${system}`, file });
    // Android also says "Linux"; an iPad asks for desktop pages as a "Macintosh", with a touch screen.
    if (/Android/.test(ua)) return get('Android', 'cdash-dashboard-android-arm64.apk');
    if (/Windows/.test(ua)) return get('Windows', 'cdash-tauri-windows-x64.exe');
    if (/Macintosh/.test(ua) && !(touchPoints > 1)) return get('Mac with Apple silicon', 'cdash-tauri-macos-arm64.dmg');
    if (/Linux/.test(ua)) return get('Linux', 'cdash-tauri-linux-x64.AppImage');
    return { label: 'See all downloads', file: null };
  }

  g.cdashLanding = { downloadFor };
  if (typeof document === 'undefined') return;

  const link = document.querySelector('#download');
  const { label, file } = downloadFor({ ua: navigator.userAgent, touchPoints: navigator.maxTouchPoints });
  if (file) {
    link.textContent = label;
    link.href = `${link.href}/download/${file}`;
  }

  const copy = document.querySelector('#copy');
  copy.addEventListener('click', async () => {
    const address = location.origin + '/';
    try {
      await navigator.clipboard.writeText(address);
      copy.textContent = 'Copied';
    } catch {
      copy.textContent = address;
    }
  });
  copy.hidden = false;
})(globalThis);

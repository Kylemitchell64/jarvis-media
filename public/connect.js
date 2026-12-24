// connect.html: fills in this PC's addresses. A separate file, because the
// site's Content-Security-Policy blocks inline scripts.
(function () {
  /** @param {string} id @param {string[]} hrefs */
  function links(id, hrefs) {
    const box = document.getElementById(id);
    box.textContent = '';
    for (const href of hrefs) {
      if (!/^https?:\/\//.test(href)) continue;
      const a = document.createElement('a');
      a.className = 'url';
      a.href = href;
      a.textContent = href;
      box.appendChild(a);
    }
  }

  fetch('/api/connect')
    .then((r) => r.json())
    .then((info) => {
      const urls = Array.isArray(info.urls) && info.urls.length ? info.urls : [location.origin];
      links('urls', urls);
      links('tvurls', urls.map((u) => `${u}/?tv=1`));
      document.getElementById('apk').textContent = `${urls[0]}/tv.apk`;
      document.getElementById('noapk').hidden = !!info.tvApk;
    })
    .catch(() => links('urls', [location.origin]));
})();

// On Android the button opens Tailscale (it declares this link). Either way the
// page returns to Jarvis by itself once the server answers.
if (/Android/.test(navigator.userAgent)) {
  const action = /** @type {HTMLAnchorElement} */ (document.getElementById('action'));
  action.href = 'intent://navigate#Intent;scheme=tailscale;package=com.tailscale.ipn;end';
  action.textContent = 'Open Tailscale';
}
setInterval(() => {
  fetch('/api/health').then((res) => { if (res.ok) location.reload(); }, () => {});
}, 5000);

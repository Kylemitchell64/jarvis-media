// When Vue or app.js does not arrive, the loading screen would stay for ever.
// Every script has run or failed by "load", so an app still cloaked then never
// started: say so and offer another try.
window.addEventListener('load', () => {
  const boot = document.querySelector('#app[v-cloak] .boot');
  if (!boot) return;
  boot.classList.add('failed');
  const retry = /** @type {HTMLButtonElement} */ (boot.querySelector('.boot-retry'));
  retry.addEventListener('click', () => location.reload());
  retry.focus(); // so OK on a TV remote is enough
});

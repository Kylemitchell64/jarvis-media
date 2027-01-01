// The one line about something that is down while Jarvis itself answers: what
// it is and what still works. Also used by the tests in Node.
(() => {
  /**
   * @param {{ services?: Record<string, string>, tunnel?: string, computers?: { id: string, name: string, online: boolean }[] }} state
   *   `services` from /api/health, `tunnel` from /api/vpn/status, `computers` from /api/computers
   * @param {string[]} closed ids the person has closed and that are still down
   * @returns {{ text: string, ids: string[], closed: string[], here: boolean }} `text` is empty when there is nothing to show
   */
  function statusLine({ services = {}, tunnel = '', computers = [] }, closed = []) {
    const parts = [
      { id: 'plex', down: services.plex === 'down', up: services.plex === 'ok', name: 'Plex' },
      { id: 'jellyfin', down: services.jellyfin === 'down', up: services.jellyfin === 'ok', name: 'Jellyfin' },
      { id: 'qbt', down: services.qbt === 'down', up: services.qbt === 'ok', name: 'qBittorrent' },
      { id: 'tunnel', down: tunnel === 'off', up: tunnel === 'on', name: 'the download tunnel' },
      ...computers.filter((c) => c.id !== 'this').map((c) => ({ id: `computer:${c.id}`, down: !c.online, up: c.online, name: c.name })),
    ];
    const down = parts.filter((p) => p.down);
    const ids = down.map((p) => p.id);
    // Closed stays closed until that thing is seen working again, not merely unanswered yet.
    const stillClosed = closed.filter((id) => !parts.some((p) => p.id === id && p.up));
    // Something here is what restarting this computer can help.
    const here = ids.some((id) => !id.startsWith('computer:'));
    if (ids.every((id) => stillClosed.includes(id))) return { text: '', ids, closed: stillClosed, here };

    const downloads = services.qbt === 'ok' && tunnel !== 'off';
    const works = [
      services.plex === 'ok' && 'Plex',
      services.jellyfin === 'ok' && 'Jellyfin',
      services.tmdb === 'ok' && 'search',
      downloads && 'downloads',
      'My List',
    ].filter(Boolean);
    const names = down.map((p) => p.name).join(', ');
    return { text: `Down: ${names}. Still working: ${works.join(', ')}.`, ids, closed: stillClosed, here };
  }

  if (typeof module === 'object') module.exports = { statusLine };
  else window.JarvisStatus = { statusLine };
})();
